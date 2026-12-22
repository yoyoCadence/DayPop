import { useEffect, useState } from 'react';
import { AuthDialog } from './auth/AuthDialog';
import { useAuth } from './auth/authContext';
import { useDayPopDataState } from './data/dataContext';
import { useStorageMode } from './hooks/useStorageMode';
import { FamilyInvitationGate } from './family/FamilyInvitationGate';
import { ReleaseNoticeDialog } from './pwa/ReleaseNoticeDialog';
import { UpdateDialog } from './pwa/UpdateDialog';
import { useAppUpdateState } from './pwa/appUpdateContext';
import { ReminderWarning } from './reminders/ReminderWarning';
import { useReminders } from './reminders/reminderContext';
import { CalendarScreen, type CalendarFocus } from './screens/calendar/CalendarScreen';
import { downloadJsonBackup } from './screens/backupDownload';
import { DataRecoveryScreen } from './screens/DataRecoveryScreen';
import { OverviewScreen } from './screens/OverviewScreen';
import { ScreenErrorFallback } from './screens/ScreenErrorFallback';
import { SearchScreen } from './screens/SearchScreen';
import { SettingsScaffoldScreen } from './screens/SettingsScaffoldScreen';
import { SharingConfirmationDialog } from './screens/SharingConfirmationDialog';
import { RetainedSharingDraftDialog } from './screens/RetainedSharingDraftDialog';
import { AppShell } from './shell/AppShell';
import { BOOT_RELEASE_WAIT_MS, dismissBoot, dismissBootAfter } from './shell/boot';
import { ErrorBoundary } from './shell/ErrorBoundary';
import { LoadingCover } from './shell/LoadingCover';
import { RemoteDataWarningBanner } from './shell/RemoteDataWarningBanner';
import { StorageWarningBanner } from './shell/StorageWarningBanner';
import { useModalLayerOpen } from './shell/useModalFocus';
import { SHELL_TAB_LABELS, type ShellTab } from './shell/tabs';

/**
 * Routes the four canonical tabs into the App shell.
 *
 * The update checker is consumed here rather than in the 設定 screen so that a
 * new release is still detected while the user is on any tab. It is owned by
 * `AppUpdateProvider` above the account-keyed subtree — DP-073.
 */
export default function App() {
  const [tab, setTab] = useState<ShellTab>('cal');
  const [authOpen, setAuthOpen] = useState(false);
  const [draftsOpen,setDraftsOpen]=useState(false);
  // Tapping a result in 搜尋 or 綜覽 opens it on the 日曆 tab, as in the原檔.
  // Screens unmount when the tab changes, so `CalendarScreen` reads this once as
  // its initial state — no effect needed.
  const [calendarFocus, setCalendarFocus] = useState<CalendarFocus | null>(null);
  // The pet greets once per App session, then its bubble opens on the lists —
  // the原檔's `greeted` (DP-169). Here rather than in `CalendarScreen`, which
  // unmounts on every tab switch.
  const [petGreeted, setPetGreeted] = useState(false);
  const updater = useAppUpdateState();
  const modalLayerOpen = useModalLayerOpen();
  const { user, isPasswordRecovery } = useAuth();
  const reminders = useReminders();

  const { state, refresh,personalData,confirmation,retainedSharingDrafts,discardSharingDraft } = useDayPopDataState();
  // The start-up screen stays over the loading cover and fades once there is a real
  // screen: the calendar with any release notice already open beneath it, or
  // the recovery / retry screen — DP-258. The notice depends on the first
  // version check, which can land after the data, so a ready calendar waits
  // for that check too, but never longer than BOOT_RELEASE_WAIT_MS. Effects run
  // after the commit, so the notice is in the page before the cover fades.
  const settled = state.status !== 'loading';
  const releaseKnown = state.status !== 'ready' || updater.releaseCheckSettled;
  useEffect(() => {
    if (!settled) return;
    if (releaseKnown) {
      dismissBoot();
      return;
    }
    return dismissBootAfter(BOOT_RELEASE_WAIT_MS);
  }, [settled, releaseKnown]);

  // Shown on every tab while the browser refuses to persist data — DP-017.
  const storageMode = useStorageMode();
  const storageWarning =
    storageMode.kind === 'memory' ? (
      <StorageWarningBanner reason={storageMode.reason} accountBacked={Boolean(user)} />
    ) : null;
  const remoteWarning =
    state.status === 'ready' && state.warning ? (
      <RemoteDataWarningBanner warning={state.warning} onRefresh={refresh} />
    ) : null;
  const reminderWarning = Boolean(reminders?.view.pendingCount && !['busy', 'loading'].includes(reminders.view.phase));
  const banner = storageWarning || remoteWarning || retainedSharingDrafts?.length || reminderWarning ? (
      <>
        <ReminderWarning onOpenSettings={state.status === 'ready' ? () => changeTab('settings') : undefined} />
        {storageWarning}
        {remoteWarning}
        {retainedSharingDrafts?.length?<div className="family-feedback" role="status">有未保存的輸入已保留。{' '}
          <button className="button secondary" type="button" onClick={()=>setDraftsOpen(true)}>查看未保存輸入</button></div>:null}
      </>
    ) : null;

  // Checked before any screen mounts. A screen that mounted over unreadable
  // data would write a blank state over it on the first edit — DP-016. The
  // provider owns this state now, so a write refused mid-session lands here
  // too, without every screen having to plumb the error up.
  if (state.status === 'blocked') {
    return (
      <AppShell tab="cal" onTabChange={() => {}} banner={banner} hideTabBar>
        <DataRecoveryScreen result={state.result} onRecovered={refresh} />
      </AppShell>
    );
  }

  // A wait that starts after the start-up screen is gone shows its look again
  // instead of a bare 載入中 page (DP-266).
  if (state.status === 'loading') return <LoadingCover />;

  if (state.status !== 'ready') {
    return (
      <AppShell tab="cal" onTabChange={() => {}} banner={banner} hideTabBar>
        <div className="dp-screen-body">
          <p className="dp-note">{state.message}</p>
          <button className="button secondary" type="button" onClick={refresh}>
            重試載入
          </button>
        </div>
      </AppShell>
    );
  }

  function focusCalendar(focus: CalendarFocus) {
    setCalendarFocus(focus);
    setTab('cal');
  }

  function changeTab(next: ShellTab) {
    // A plain tab tap is not a focus request; clearing here stops a stale focus
    // from re-opening a sheet the next time 日曆 is visited.
    setCalendarFocus(null);
    setTab(next);
  }

  return (
    <AppShell
      tab={tab}
      onTabChange={changeTab}
      banner={banner}
      dialogs={
        <>
          <AuthDialog open={authOpen} onClose={() => setAuthOpen(false)} />
          <FamilyInvitationGate timezone={state.data.preferences.timezone} authOpen={authOpen || isPasswordRecovery} onOpenAuth={() => setAuthOpen(true)} />
          {confirmation ? <SharingConfirmationDialog request={confirmation}/> : null}
          {draftsOpen?<RetainedSharingDraftDialog drafts={retainedSharingDrafts ?? []} onDiscard={key=>discardSharingDraft?.(key)} onClose={()=>setDraftsOpen(false)}/>:null}
          {/* At most one release dialog at a time, most actionable first: an
              update to take, then the answer to a 檢查更新 the user just
              pressed, then this version's notes if this device has not shown
              them yet — DP-090. None of them opens over a dialog the person
              has open; each waits until it closes — DP-156. */}
          {modalLayerOpen ? null : updater.availableRelease ? (
            <UpdateDialog
              release={updater.availableRelease}
              preparing={updater.preparing}
              error={updater.updateError}
              onUpdate={() => void updater.updateNow()}
              onLater={updater.dismissUpdate}
            />
          ) : updater.checkResult ? (
            <ReleaseNoticeDialog
              notice={{
                kind: 'check',
                currentVersion: updater.currentVersion,
                result: updater.checkResult,
              }}
              onClose={updater.clearCheckResult}
            />
          ) : updater.whatsNew ? (
            <ReleaseNoticeDialog
              notice={{ kind: 'whats-new', release: updater.whatsNew }}
              onClose={updater.acknowledgeWhatsNew}
            />
          ) : null}
        </>
      }
    >
      {/* A screen that throws while rendering is replaced on its own; the tab
          bar and the other tabs stay usable. Keyed by tab so another tab never
          inherits the error — DP-139. The fallback can export the data itself,
          because 設定 may be the screen that failed — DP-143. */}
      <ErrorBoundary
        key={tab}
        fallback={(caught) => (
          <ScreenErrorFallback
            {...caught}
            screen={SHELL_TAB_LABELS[tab]}
            onDownloadBackup={() =>
              downloadJsonBackup(personalData ?? state.data, updater.currentVersion, user?.id ?? null).omittedAttachments
            }
            onReload={() => window.location.reload()}
          />
        )}
      >
        {tab === 'cal' && (
          <CalendarScreen
            focus={calendarFocus}
            onGoSearch={() => changeTab('search')}
            petGreeted={petGreeted}
            onPetGreeted={() => setPetGreeted(true)}
          />
        )}
        {tab === 'search' && (
          <SearchScreen
            onOpenEvent={(id) => focusCalendar({ kind: 'event', id })}
            onOpenDay={(dateKey) => focusCalendar({ kind: 'day', dateKey })}
          />
        )}
        {tab === 'overview' && (
          <OverviewScreen
            onOpenEvent={(id) => focusCalendar({ kind: 'event', id })}
            onOpenDay={(dateKey) => focusCalendar({ kind: 'day', dateKey })}
          />
        )}
        {tab === 'settings' && (
          <SettingsScaffoldScreen updater={updater} onOpenAuth={() => setAuthOpen(true)} />
        )}
      </ErrorBoundary>
    </AppShell>
  );
}
