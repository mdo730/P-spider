use reqwest::{blocking, header, StatusCode as HttpStatus, Url};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const SPACING: Duration = Duration::from_millis(1200);
const MAX_REDIRECTS: usize = 5;
const FALLBACK_COOLDOWN: Duration = Duration::from_secs(600);
const MAX_TICKETS: usize = 128;

static PORT: Mutex<Option<u16>> = Mutex::new(None);
static TICKETS: std::sync::LazyLock<Mutex<HashMap<String, Arc<Ticket>>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
static LIMITER: Mutex<Limiter> = Mutex::new(Limiter { last_start: None, until_ms: 0 });

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    status: Option<u16>,
    retry_at: Option<u64>,
    detail: Option<&'static str>,
}

struct Ticket {
    token: String,
    url: Url,
    client: blocking::Client,
    user_agent: String,
    outcome: Mutex<Outcome>,
    canceled: AtomicBool,
    in_use: AtomicBool,
}

struct Limiter {
    last_start: Option<Instant>,
    until_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
        .try_into().unwrap_or(0)
}

fn retry_delay(retry_after: Option<&str>, date: Option<&str>, received: SystemTime) -> Option<Duration> {
    retry_after.and_then(|raw| {
        let raw = raw.trim();
        if let Ok(seconds) = raw.parse::<u64>() {
            return Some(Duration::from_secs(seconds));
        }
        let deadline = httpdate::parse_http_date(raw).ok()?;
        let server_time = date.and_then(|value| httpdate::parse_http_date(value).ok()).unwrap_or(received);
        Some(deadline.duration_since(server_time).unwrap_or_default())
    })
}

fn deadline_ms(received: SystemTime, duration: Duration) -> u64 {
    let received = received.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    // JavaScript Date's representable range is smaller than a u64 timestamp.
    received.saturating_add(duration.as_millis()).min(8_640_000_000_000_000) as u64
}

fn valid_target(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https" && url.port_or_known_default() == Some(443) &&
        url.username().is_empty() && url.password().is_none() &&
        crate::network::is_pawchive_host(host) &&
        (url.path().starts_with("/data/") || url.path().starts_with("/thumbnail/data/"))
}

fn start_request<'a>(limiter: &'a Mutex<Limiter>, interval: Duration, ticket: &Ticket) -> Result<MutexGuard<'a, Limiter>, Outcome> {
    loop {
        if ticket.canceled.load(Ordering::Acquire) {
            return Err(Outcome { detail: Some("canceled"), ..Outcome::default() });
        }
        let wait = {
            let locked = limiter.lock().map_err(|_| Outcome {
                detail: Some("limiter_unavailable"), ..Outcome::default()
            })?;
            if locked.until_ms > now_ms() {
                return Err(Outcome { status: Some(429), retry_at: Some(locked.until_ms), detail: None });
            }
            let delay = locked.last_start.map_or(Duration::ZERO, |last| interval.saturating_sub(last.elapsed()));
            if delay.is_zero() {
                return Ok(locked);
            }
            delay
        };
        thread::sleep(wait.min(Duration::from_millis(150)));
    }
}

fn send_upstream(
    ticket: &Ticket, range: Option<&str>, head: bool, limiter: &Mutex<Limiter>,
    interval: Duration, allow: impl Fn(&Url) -> bool,
) -> Result<blocking::Response, Outcome> {
    let mut url = ticket.url.clone();
    for hop in 0..=MAX_REDIRECTS {
        if !allow(&url) {
            return Err(Outcome { detail: Some("unsafe_redirect"), ..Outcome::default() });
        }
        let mut permit = start_request(limiter, interval, ticket)?;
        let mut call = if head { ticket.client.head(url.clone()) } else { ticket.client.get(url.clone()) }
            .header(header::USER_AGENT, &ticket.user_agent)
            .header(header::ACCEPT, "*/*")
            .header(header::ACCEPT_ENCODING, "identity");
        if let Some(value) = range {
            call = call.header(header::RANGE, value);
        }
        let sent = call.send();
        // Keep the guard until headers arrive so requests from different workers cannot converge.
        permit.last_start = Some(Instant::now());
        let response = sent.map_err(|err| Outcome {
            detail: Some(if err.is_timeout() { "timeout" } else { "upstream_connection" }),
            ..Outcome::default()
        })?;
        let status = response.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_REDIRECTS {
                return Err(Outcome { detail: Some("too_many_redirects"), ..Outcome::default() });
            }
            url = response.headers().get(header::LOCATION).and_then(|entry| entry.to_str().ok())
                .and_then(|location| url.join(location).ok()).ok_or(Outcome {
                    detail: Some("invalid_redirect"), ..Outcome::default()
                })?;
            continue;
        }
        if status == HttpStatus::TOO_MANY_REQUESTS {
            let headers = response.headers();
            let read = |key| headers.get(key).and_then(|value| value.to_str().ok());
            let received = SystemTime::now();
            let specified = retry_delay(read(header::RETRY_AFTER), read(header::DATE), received);
            let until_ms = deadline_ms(received, specified.unwrap_or(FALLBACK_COOLDOWN));
            permit.until_ms = permit.until_ms.max(until_ms);
            return Err(Outcome { status: Some(429), retry_at: specified.map(|_| until_ms), detail: None });
        }
        if !status.is_success() {
            return Err(Outcome { status: Some(status.as_u16()), ..Outcome::default() });
        }
        let encoded = response.headers().get(header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok()).is_some_and(|value| !value.eq_ignore_ascii_case("identity"));
        if encoded {
            return Err(Outcome { detail: Some("unsupported_encoding"), ..Outcome::default() });
        }
        return Ok(response);
    }
    unreachable!()
}

fn respond(request: Request, ticket: Arc<Ticket>, limiter: &Mutex<Limiter>,
    interval: Duration, allow: impl Fn(&Url) -> bool) {
    let head = request.method() == &Method::Head;
    if !head && request.method() != &Method::Get {
        let _ = request.respond(Response::empty(StatusCode(405)));
        return;
    }
    if ticket.in_use.swap(true, Ordering::AcqRel) {
        let _ = request.respond(Response::empty(StatusCode(503)));
        return;
    }
    struct Release<'a>(&'a AtomicBool);
    impl Drop for Release<'_> {
        fn drop(&mut self) { self.0.store(false, Ordering::Release); }
    }
    let _release = Release(&ticket.in_use);
    let range = request.headers().iter().find(|field| field.field.equiv("Range"))
        .map(|field| field.value.as_str());
    if range.is_some_and(|value| {
        value.len() > 64 || !value.starts_with("bytes=") ||
            !value[6..].bytes().all(|byte| byte.is_ascii_digit() || byte == b'-')
    }) {
        let _ = request.respond(Response::empty(StatusCode(416)));
        return;
    }
    match send_upstream(&ticket, range, head, limiter, interval, allow) {
        Ok(response) => {
            let status = response.status().as_u16();
            if let Ok(mut result) = ticket.outcome.lock() {
                *result = Outcome { status: Some(status), ..Outcome::default() };
            }
            let mut headers = Vec::new();
            for key in [header::CONTENT_TYPE, header::CONTENT_RANGE, header::ACCEPT_RANGES] {
                if let Some(value) = response.headers().get(&key) {
                    if let Ok(item) = Header::from_bytes(key.as_str().as_bytes(), value.as_bytes()) {
                        headers.push(item);
                    }
                }
            }
            // HEAD has no body, so reqwest's body length is zero even for a nonempty file.
            let size = if head {
                response.headers().get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse::<usize>().ok())
            } else {
                response.content_length().and_then(|n| usize::try_from(n).ok())
            };
            // tiny_http otherwise drops Content-Length at 32 KiB. Unknown lengths still stream chunked.
            let outgoing = Response::new(StatusCode(status), headers, response, size, None)
                .with_chunked_threshold(usize::MAX);
            let _ = request.respond(outgoing);
        }
        Err(outcome) => {
            let code = outcome.status.filter(|code| (400..=599).contains(code)).unwrap_or(502);
            let mut response = Response::empty(StatusCode(code));
            if let Some(deadline) = outcome.retry_at {
                let seconds = deadline.saturating_sub(now_ms()).div_ceil(1000);
                if let Ok(header) = Header::from_bytes("Retry-After", seconds.to_string()) {
                    response.add_header(header);
                }
            }
            if let Ok(mut result) = ticket.outcome.lock() { *result = outcome; }
            let _ = request.respond(response);
        }
    }
}

fn get_port() -> Result<u16, &'static str> {
    let mut port = PORT.lock().map_err(|_| "relay_unavailable")?;
    if let Some(existing) = *port { return Ok(existing); }
    let server = Server::http("127.0.0.1:0").map_err(|_| "relay_unavailable")?;
    let selected = server.server_addr().to_ip().ok_or("relay_unavailable")?.port();
    let server = Arc::new(server);
    for _ in 0..2 {
        let server = server.clone();
        thread::spawn(move || {
            for request in server.incoming_requests() {
                let ticket = (|| {
                    let (gid, token) = request.url().strip_prefix("/download/")?.split_once('/')?;
                    let tickets = TICKETS.lock().ok()?;
                    let ticket = tickets.get(gid)?;
                    (token == ticket.token).then(|| ticket.clone())
                })();
                if let Some(ticket) = ticket {
                    respond(request, ticket, &LIMITER, SPACING, valid_target);
                } else {
                    let _ = request.respond(Response::empty(StatusCode(404)));
                }
            }
        });
    }
    *port = Some(selected);
    Ok(selected)
}

fn client(proxy: &str) -> Result<blocking::Client, &'static str> {
    let mut builder = blocking::Client::builder().no_proxy().gzip(false)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(3600))
        .redirect(reqwest::redirect::Policy::none());
    if !proxy.is_empty() {
        builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| "invalid_proxy")?);
    }
    builder.build().map_err(|_| "relay_unavailable")
}

#[tauri::command]
pub async fn pawchive_register_download(
    url: String, proxy_url: String, aria_version: String, gid: String, token: String,
) -> Result<String, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = Url::parse(&url).map_err(|_| "invalid_download_url")?;
        if !valid_target(&target) { return Err("invalid_download_url"); }
        let hex = |value: &str, length: usize| value.len() == length && value.bytes().all(|ch| ch.is_ascii_hexdigit());
        if !hex(&gid, 16) || !hex(&token, 32) || aria_version.len() > 32 ||
            aria_version.split('.').count() != 3 ||
            !aria_version.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
            return Err("invalid_relay_registration");
        }
        let port = get_port()?;
        let ticket = Ticket {
            token: token.clone(), url: target, client: client(&proxy_url)?,
            user_agent: format!("aria2/{}", aria_version), outcome: Mutex::default(),
            canceled: AtomicBool::new(false), in_use: AtomicBool::new(false),
        };
        let mut tickets = TICKETS.lock().map_err(|_| "relay_unavailable")?;
        if tickets.len() >= MAX_TICKETS || tickets.contains_key(&gid) {
            return Err("relay_busy");
        }
        tickets.insert(gid.clone(), Arc::new(ticket));
        Ok(format!("http://127.0.0.1:{}/download/{}/{}", port, gid, token))
    }).await.map_err(|_| "relay_unavailable")?
}

#[tauri::command]
pub async fn pawchive_finish_download(gid: String) -> Option<Outcome> {
    tauri::async_runtime::spawn_blocking(move || {
        let ticket = TICKETS.lock().ok()?.remove(&gid)?;
        ticket.canceled.store(true, Ordering::Release);
        let outcome = ticket.outcome.lock().ok()?.clone();
        Some(outcome)
    }).await.ok().flatten()
}


#[cfg(test)]
mod tests {
    use super::*;

    fn ticket(url: Url) -> Ticket {
        Ticket {
            token: "test".into(), url, client: client("").unwrap(), user_agent: "aria2/1.37.0".into(),
            outcome: Mutex::default(), canceled: AtomicBool::new(false), in_use: AtomicBool::new(false),
        }
    }

    #[test]
    fn pawchive_transfer_spaces_redirects_and_blocks_followup_after_429() {
        let origin = Server::http("127.0.0.1:0").unwrap();
        let address = origin.server_addr().to_ip().unwrap();
        let thread = thread::spawn(move || {
            let mut times = Vec::new();
            for expected in ["/start", "/limited"] {
                let req = origin.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
                assert_eq!(req.url(), expected);
                assert!(req.headers().iter().any(|h| h.field.equiv("User-Agent") && h.value.as_str() == "aria2/1.37.0"));
                times.push(Instant::now());
                let (code, name, value) = if expected == "/start" {
                    (302, "Location", "/limited")
                } else { (429, "Retry-After", "60") };
                req.respond(Response::empty(StatusCode(code))
                    .with_header(Header::from_bytes(name, value).unwrap())).unwrap();
            }
            times
        });
        let target = Url::parse(&format!("http://{}/start", address)).unwrap();
        let gate = Mutex::new(Limiter { last_start: None, until_ms: 0 });
        let request = ticket(target.clone());
        let allow = |candidate: &Url| candidate.origin() == target.origin();
        let outcome = send_upstream(&request, None, false, &gate, Duration::from_millis(75), allow).unwrap_err();
        assert_eq!(outcome.status, Some(429));
        assert!(outcome.retry_at.unwrap() >= now_ms() + 58_000);
        let blocked = send_upstream(&request, None, false, &gate, Duration::ZERO, allow).unwrap_err();
        assert_eq!(blocked.retry_at, outcome.retry_at);
        let times = thread.join().unwrap();
        assert!(times[1].duration_since(times[0]) >= Duration::from_millis(72));
    }

    #[test]
    fn pawchive_transfer_validates_targets_and_retry_date() {
        for value in [
            "https://n4.pawchive.pw/data/a.jpg", "https://img.pawchive.pw/thumbnail/data/a.jpg",
        ] {
            assert!(valid_target(&Url::parse(value).unwrap()));
        }
        for value in [
            "https://n4.pawchive.pw.bad.test/data/a.jpg", "https://localhost/data/a.jpg",
            "https://n2.pawchive.pw:8443/data/x", "https://n2.pawchive.pw/api/v1",
        ] {
            assert!(!valid_target(&Url::parse(value).unwrap()));
        }
        let received = UNIX_EPOCH + Duration::from_secs(500);
        let remote = "Wed, 21 Oct 2015 07:27:00 GMT";
        let deadline = "Wed, 21 Oct 2015 07:28:00 GMT";
        assert_eq!(deadline_ms(received, retry_delay(Some(deadline), Some(remote), received).unwrap()), 560_000);
        assert_eq!(deadline_ms(received, retry_delay(Some("1200"), None, received).unwrap()), 1_700_000);
    }

    #[test]
    fn pawchive_transfer_preserves_known_and_unknown_lengths() {
        let origin = Server::http("127.0.0.1:0").unwrap();
        let relay = Server::http("127.0.0.1:0").unwrap();
        let target = Url::parse(&format!("http://{}/asset", origin.server_addr().to_ip().unwrap())).unwrap();
        let url = format!("http://{}/download", relay.server_addr().to_ip().unwrap());
        let timeout = Duration::from_secs(3);
        let origin_thread = thread::spawn(move || {
            for threshold in [usize::MAX, usize::MAX, 1] {
                let request = origin.recv_timeout(timeout).unwrap().unwrap();
                request.respond(Response::from_data(vec![42u8; 65536])
                    .with_chunked_threshold(threshold)).unwrap();
            }
        });
        let relay_thread = thread::spawn(move || {
            let gate = Mutex::new(Limiter { last_start: None, until_ms: 0 });
            let expected_origin = target.origin();
            let ticket = Arc::new(ticket(target));
            for _ in 0..3 {
                let request = relay.recv_timeout(timeout).unwrap().unwrap();
                respond(request, ticket.clone(), &gate, Duration::ZERO, |url| url.origin() == expected_origin);
            }
        });
        let client = client("").unwrap();
        let head = client.head(&url).send().unwrap();
        assert_eq!(head.headers().get(header::CONTENT_LENGTH).unwrap(), "65536");
        for length in [Some(65536), None] {
            let output = client.get(&url).send().unwrap();
            assert_eq!(output.content_length(), length);
            assert_eq!(output.bytes().unwrap().as_ref(), vec![42u8; 65536]);
        }
        origin_thread.join().unwrap();
        relay_thread.join().unwrap();
    }

    #[test]
    fn pawchive_transfer_passes_range_and_streams_response_through_loopback() {
        let origin = Server::http("127.0.0.1:0").unwrap();
        let address = origin.server_addr().to_ip().unwrap();
        let origin_thread = thread::spawn(move || {
            let req = origin.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
            assert!(req.headers().iter().any(|h| h.field.equiv("Range") && h.value.as_str() == "bytes=2-"));
            // A large range must keep its own length as well as the full resource size.
            let response = Response::from_data(vec![7u8; 524288])
                .with_chunked_threshold(usize::MAX)
                .with_status_code(StatusCode(206))
                .with_header(Header::from_bytes("Content-Range", "bytes 2-524289/524290").unwrap());
            req.respond(response).unwrap();
        });
        let relay = Server::http("127.0.0.1:0").unwrap();
        let loopback = relay.server_addr().to_ip().unwrap();
        let target = Url::parse(&format!("http://{}/range", address)).unwrap();
        let relay_thread = thread::spawn(move || {
            let request = relay.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
            let gate = Mutex::new(Limiter { last_start: None, until_ms: 0 });
            let expected_origin = target.origin();
            respond(request, Arc::new(ticket(target)), &gate, Duration::ZERO, |url| url.origin() == expected_origin);
        });
        let output = client("").unwrap().get(format!("http://{}", loopback))
            .header(header::RANGE, "bytes=2-").send().unwrap();
        assert_eq!(output.status().as_u16(), 206);
        assert_eq!(output.headers().get(header::CONTENT_RANGE).unwrap(), "bytes 2-524289/524290");
        assert_eq!(output.content_length(), Some(524288));
        assert_eq!(output.bytes().unwrap().as_ref(), vec![7u8; 524288]);
        origin_thread.join().unwrap();
        relay_thread.join().unwrap();
    }


    #[cfg(windows)]
    #[test]
    fn pawchive_transfer_streams_to_bundled_aria2_with_broken_global_proxy() {
        use std::os::windows::process::CommandExt;

        let origin = Server::http("127.0.0.1:0").unwrap();
        let origin_addr = origin.server_addr().to_ip().unwrap();
        let origin_thread = thread::spawn(move || {
            let request = origin.recv_timeout(Duration::from_secs(6)).unwrap().unwrap();
            assert_eq!(request.url(), "/asset?f=cover.jpeg");
            assert!(request.headers().iter().any(|h| h.field.equiv("User-Agent") && h.value.as_str() == "aria2/1.37.0"));
            request.respond(Response::from_data(b"fixture media contents".to_vec())).unwrap();
        });
        let relay = Server::http("127.0.0.1:0").unwrap();
        let relay_addr = relay.server_addr().to_ip().unwrap();
        let url = Url::parse(&format!("http://{origin_addr}/asset?f=cover.jpeg")).unwrap();
        let relay_thread = thread::spawn(move || {
            let request = relay.recv_timeout(Duration::from_secs(6)).unwrap().unwrap();
            let gate = Mutex::new(Limiter { last_start: None, until_ms: 0 });
            let expected_origin = url.origin();
            respond(request, Arc::new(ticket(url)), &gate, Duration::ZERO, |url| url.origin() == expected_origin);
        });
        let root = std::env::temp_dir().join(format!("p-spider-relay-test-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir(&root).unwrap();
        let exe = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries/aria2c-x86_64-pc-windows-msvc.exe");
        let output = std::process::Command::new(exe)
            .creation_flags(0x0800_0000)
            .args(["--no-conf=true", "--max-tries=1", "--timeout=5",
                   "--all-proxy=http://127.0.0.1:1", "--no-proxy=127.0.0.1", "--out=fixture.jpg"])
            .arg(format!("--dir={}", root.display()))
            .arg(format!("http://{relay_addr}/download/test")).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
        let file = root.join("fixture.jpg");
        assert_eq!(std::fs::read(&file).unwrap(), b"fixture media contents");
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(root).unwrap();
        origin_thread.join().unwrap();
        relay_thread.join().unwrap();
    }

}
