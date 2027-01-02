import { useEffect } from 'react';
import { startSubscriptionScheduler } from '../stores/subscription';
import { usePollSystemProxyUrl } from './background-tasks/usePollSystemProxyUrl';
import { useAriaBinding } from './background-tasks/useAriaBinding';
import { useTaskNotifications } from './background-tasks/useTaskNotifications';
import { useCheckUpdateAuto } from './background-tasks/useCheckUpdateAuto';
import { useImageSearchRequests } from './background-tasks/useImageSearchRequests';
import { usePixivAuthRequests } from './background-tasks/usePixivAuthRequests';
import { useSingleInstanceFocus } from './background-tasks/useSingleInstanceFocus';

export function useRunBackgroundTasks() {
  useTaskNotifications();
  usePollSystemProxyUrl();
  useAriaBinding();
  useEffect(() => {
    if ('__TAURI__' in window || '__TAURI_INTERNALS__' in window) startSubscriptionScheduler();
  }, []);
  useCheckUpdateAuto();
  useImageSearchRequests();
  usePixivAuthRequests();
  useSingleInstanceFocus();
}
