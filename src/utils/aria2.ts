import { invoke } from '@tauri-apps/api';
import { Child, Command } from '@tauri-apps/api/shell';
import { EventEmitter } from './event';
import * as R from 'ramda';

export enum AriaStatus {
  Waiting = 'waiting',
  Active = 'active',
  Paused = 'paused',
  Error = 'error',
  Complete = 'complete',
  Removed = 'removed',
}

export type AriaResult = any;
export interface AriaTask {
  gid: AriaGid;
  status: AriaStatus;
  [key: string]: any;
}

export type AriaGid = string;

function hideTransferToken(message: string): string {
  return message.replace(/(127[.]0[.]0[.]1:[0-9]+[/]download[/][A-Fa-f0-9]+[/])[A-Fa-f0-9]+/g, '$1[hidden]');
}

function redactTaskError(task: AriaTask): AriaTask {
  return typeof task?.errorMessage === 'string'
    ? { ...task, errorMessage: hideTransferToken(task.errorMessage) }
    : task;
}


class Aria2 {
  #ready = false;
  get ready() {
    return this.#ready;
  }
  #secret = crypto.randomUUID();
  #port = 6802;
  #ws?: WebSocket;
  #command?: Command;
  #child?: Child;
  #invokeId = 0;
  #globalOptions: Record<string, string> = {};
  #engineVersion?: string;
  get engineVersion(): string | undefined {
    return this.#engineVersion;
  }
  #appliedProxyUrl?: string;
  get appliedProxyUrl(): string | undefined {
    return this.#ws?.readyState === WebSocket.OPEN ? this.#appliedProxyUrl : undefined;
  }
  #callbackMap = new Map<number, (data: any) => void>();

  get #tokenParam() {
    return `token:${this.#secret}`;
  }

  #onBeforeUnload = this.#_onBeforeUnload.bind(this);
  #onStderr = this.#_onStderr.bind(this);
  #onWsMessage = this.#_onWsMessage.bind(this);

  onReady = new EventEmitter();
  onDownloadStart = new EventEmitter<string>();
  onDownloadPause = new EventEmitter<string>();
  onDownloadStop = new EventEmitter<string>();
  onDownloadComplete = new EventEmitter<string>();
  onDownloadError = new EventEmitter<string>();
  #log?: ICategoriedLogger;

  async bootstrap() {
    if (this.#ready) throw new Error('Aria2 is already ready');

    this.#log = log.category('ARIA');
    // 使用系统分配的空闲回环端口：固定端口被残留 aria2c 占用时，
    // websocket 会连到旧进程（RPC secret 不匹配）导致 addUri 报 Unauthorized。
    try {
      const freePort = await invoke<number>('find_free_port');
      if (freePort > 0) this.#port = freePort;
    } catch (err) {
      this.#log?.warn('find_free_port failed, fallback to default port', err);
    }
    /**
     * 启动 Aria2c 子进程
     */
    const args = [
      '--enable-rpc',
      '--rpc-secret',
      this.#secret,
      '--rpc-listen-port',
      this.#port.toString(),
      // 限制并发：Cloudflare 对同一 IP 的突发并发会 429/403（pawchive 批量下载），
      // 降低同时下载数与单服务器连接数，减少被限流
      '--max-concurrent-downloads=3',
      '--max-connection-per-server=1',
    ];
    this.#command = Command.sidecar('binaries/aria2c', args);
    this.#log.info('Spawn with args:', args);
    this.#child = await this.#command.spawn();
    this.#log?.info('Wait for listening...');
    await new Promise((resolve, reject) => {
      const onStdout = (message: string) => {
        if (
          !this.ready &&
          message.includes('IPv4 RPC: listening on TCP port')
        ) {
          this.#log?.info('Child process launched');
          this.#command!.stdout.removeListener('data', onStdout);
          this.#command!.stdout.removeListener('data', onStderr);
          resolve(null);
        }
      };
      const onStderr = (message: string) => {
        this.#command!.stdout.removeListener('data', onStdout);
        this.#command!.stdout.removeListener('data', onStderr);
        reject(new Error(message));
      };
      this.#command!.stdout.on('data', onStdout);
      this.#command!.stderr.on('data', onStderr);
    });

    /**
     * 连接 Websocket
     */
    this.#log.info('Connecting websocket...');
    this.#ws = new WebSocket(`ws://127.0.0.1:${this.#port}/jsonrpc`);
    await new Promise((resolve, reject) => {
      const onError = (ev: any) => {
        this.#log?.error('Failed to connect websocket', ev);
        reject(new Error('Failed to connect websocket'));
      };
      this.#ws!.addEventListener(
        'open',
        () => {
          this.#log?.info('Websocket connected');
          this.#ready = true;
          this.#ws!.removeEventListener('error', onError);
          resolve(null);
        },
        { once: true },
      );
      this.#ws!.addEventListener('error', onError, { once: true });
    });

    // 先挂消息监听，再校验 RPC 鉴权（避免连到占用端口且 secret 不同的旧进程却无感知）
    this.#ws!.addEventListener('message', this.#onWsMessage);
    try {
      const info = await this.invoke('aria2.getVersion');
      this.#engineVersion = typeof info?.version === 'string' ? info.version : undefined;
    } catch (err) {
      try {
        this.#ws!.close();
      } catch {
        // ignore
      }
      try {
        await this.#child?.kill();
      } catch {
        // ignore
      }
      this.#ready = false;
      throw new Error(`Aria2 RPC 鉴权失败：${String(err)}`);
    }

    /**
     * 绑定一些事件
     */
    window.addEventListener('beforeunload', this.#onBeforeUnload);
    this.#command!.stderr.on('data', this.#onStderr);
  }

  #_onBeforeUnload() {
    this.#log?.info('Window before unload');
    this.#ws!.close();
    this.#child!.kill();
  }

  #_onStderr(message: string) {
    this.#log?.error('Stderr', message);
  }

  async #_onWsMessage(ev: MessageEvent) {
    let data: any;

    try {
      data = JSON.parse(ev.data);
    } catch (err) {
      this.#log?.error('Parse json error:', ev.data, err);
      return;
    }

    this.#log?.debug('Ws received:', data);

    if (data.id) {
      const id = Number(data.id);
      const fn = this.#callbackMap.get(id);
      if (fn) {
        fn(data);
        this.#callbackMap.delete(id);
      } else {
        this.#log?.warn(`Callback ${id} is not exists`);
      }
    } else if (data.method) {
      // Event
      const gid: string = data.params[0].gid;
      await this.#onAriaEvent(data.method, gid);
    } else {
      this.#log?.warn('Unknown message:', ev.data);
    }
  }

  async #onAriaEvent(method: string, gid: string) {
    this.#log?.info(`Received event method=${method} gid=${gid}`);
    switch (method) {
      case 'aria2.onDownloadStart':
        this.onDownloadStart.emit(gid);
        break;
      case 'aria2.onDownloadPause':
        this.onDownloadPause.emit(gid);
        break;
      case 'aria2.onDownloadStop':
        this.onDownloadStop.emit(gid);
        break;
      case 'aria2.onDownloadComplete':
        this.onDownloadComplete.emit(gid);
        break;
      case 'aria2.onDownloadError':
        this.onDownloadError.emit(gid);
        break;
      default:
        this.#log?.warn('Unknown event:', method);
        break;
    }
  }

  async #updateGlobalOptions(options: Record<string, string>) {
    this.#globalOptions = options;
    this.#log?.info('Update global options:', this.#globalOptions);
    await this.invoke('aria2.changeGlobalOption', this.#globalOptions);
  }

  ensureReady() {
    if (!this.ready) throw new Error('Aria2 is not ready yet');
  }

  async updateProxy(proxyUrl: string) {
    this.#appliedProxyUrl = undefined;
    await this.#updateGlobalOptions({
      ...this.#globalOptions,
      'all-proxy': proxyUrl,
    });
    if (this.#globalOptions['all-proxy'] === proxyUrl) this.#appliedProxyUrl = proxyUrl;
  }

  async #invoke(
    method: string,
    params: any[],
  ): Promise<AriaResult | AriaResult[]> {
    this.ensureReady();
    return new Promise((resolve, reject) => {
      const id = this.#invokeId++;
      const payload = {
        jsonrpc: '2.0',
        id: id.toString(),
        method,
        params,
      };
      // Transfer URLs may contain local one-use credentials. Do not include RPC tokens in logs.
      const omitDetails = ['aria2.addUri', 'aria2.tellStatus', 'system.multicall', 'aria2.getUris'].includes(method);
      this.#log?.debug("Call " + method + " id=" + id, omitDetails ? undefined : params.slice(1));
      this.#ws!.send(JSON.stringify(payload));

      this.#callbackMap.set(id, (data: any) => {
        if (data.error) {
          const err = new Error(
            'Aria2 调用 ' + method + ' 失败：' +
              hideTransferToken(String(data.error.message)),
          );
          this.#log?.error(
            `Return ${method} id=${id} error=`,
            err.message,
            'params=',
            omitDetails ? undefined : params.slice(1),
          );
          reject(err);
          return;
        }
        this.#log?.debug(`Return ${method} id=${id}`, omitDetails ? undefined : data.result);
        resolve(data.result);
      });
    });
  }

  async invoke(method: string, ...args: any[]): Promise<AriaResult> {
    return this.#invoke(method, [this.#tokenParam, ...args]);
  }

  async batchInvoke(
    payload: { methodName: string; params: any[] }[],
  ): Promise<AriaResult[]> {
    return (await this.#invoke('system.multicall', [
      payload.map((item) => ({
        methodName: item.methodName,
        params: [this.#tokenParam, ...item.params],
      })),
    ])) as AriaResult[];
  }

  async tellStatus(gid: AriaGid): Promise<AriaTask>;
  async tellStatus(gid: AriaGid[]): Promise<Record<AriaGid, AriaTask>>;
  async tellStatus(gid: AriaGid | AriaGid[]) {
    if (!Array.isArray(gid)) return redactTaskError(await this.invoke('aria2.tellStatus', gid));

    const results = await aria2.batchInvoke(
      gid.map((id) => ({
        methodName: 'aria2.tellStatus',
        params: [id],
      })),
    );

    const resultMap = R.pipe(
      R.flatten,
      R.filter<any>(R.isNotNil),
      R.map<any, [string, any]>((r: AriaTask) => [r.gid, redactTaskError(r)]),
      R.fromPairs,
    )(results);

    return resultMap;
  }
}

export const aria2 = new Aria2();
