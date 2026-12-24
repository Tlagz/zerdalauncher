import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { usePick, useStore } from './store';
import { CustomizePage } from './components/CustomizePage';
import { applyAppearance, auroraBlobStyles } from './appearance';
import { configureSounds, initUiSounds } from './ui/sounds';
import { resolveAppearance } from '../shared/appearance';
import { Sidebar } from './components/Sidebar';
import { HomePage } from './components/HomePage';
import { InstancesPage } from './components/InstancesPage';
import { ScreenshotsPage } from './components/ScreenshotsPage';
import { PacksPage } from './components/PacksPage';
import { ServersPage } from './components/ServersPage';
import { AccountsPage } from './components/AccountsPage';
import { SettingsPage } from './components/SettingsPage';
import { LoginScreen } from './components/LoginScreen';
import { StatusBar } from './components/StatusBar';
import { UpdateBanner } from './components/UpdateBanner';
import { CrashModal } from './components/CrashModal';
import { CommandPalette } from './components/CommandPalette';
import { InviteModal } from './components/InviteModal';
import { checkClipboardInvite } from './invites';
import { FeedbackHost, alertDialog, showToast } from './ui/feedback';

export default function App() {
  const { page, accounts, refreshAccounts, refreshInstances, refreshSettings, refreshServers } = usePick('page', 'accounts', 'refreshAccounts', 'refreshInstances', 'refreshSettings', 'refreshServers');

  const settings = useStore((s) => s.settings);
  const backgroundImage = useStore((s) => s.backgroundImage);
  const crash = useStore((s) => s.crash);
  const invite = useStore((s) => s.invite);

  // Every view opens at its top; going back from an instance returns to the same spot on the list.
  const view = useStore((s) => (s.page === 'instances' && s.selectedInstanceId ? 'instance' : s.page));
  const mainRef = useRef<HTMLDivElement>(null);
  const shownView = useRef<string>(view);
  const listScroll = useRef(0);
  useLayoutEffect(() => {
    const back = shownView.current === 'instance' && view === 'instances';
    shownView.current = view;
    if (mainRef.current) mainRef.current.scrollTop = back ? listScroll.current : 0;
  }, [view]);

  // An invite copied from Discord shows up when the user switches to the launcher.
  useEffect(() => {
    const onFocus = () => void checkClipboardInvite();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  const appearance = useMemo(() => resolveAppearance(settings?.appearance), [settings?.appearance]);

  useEffect(() => {
    refreshAccounts();
    refreshInstances();
    refreshSettings();
    refreshServers();
    window.api.appearance.background().then((img) => useStore.setState({ backgroundImage: img }));
  }, []);

  // Apply the selected UI theme to <html data-theme="…">.
  useEffect(() => {
    document.documentElement.dataset.theme = settings?.theme || 'default';
  }, [settings?.theme]);

  // Personalization: accent, background, motion, glass, radius, sidebar, zoom.
  useEffect(() => {
    if (settings) applyAppearance(appearance);
    configureSounds(appearance.sounds, appearance.soundVolume);
    initUiSounds();
  }, [appearance, settings]);
  const blobs = auroraBlobStyles(appearance.accent);
  const showImage = appearance.background === 'image' && !!backgroundImage;

  // A pack opened via double-click (.zerda file association) is imported by the
  // main process; refresh the list and tell the user when it finishes.
  useEffect(() => {
    return window.api.modpacks.onImported((r) => {
      if (r.ok) {
        refreshInstances();
        useStore.getState().setPage('instances');
        showToast(`Zaimportowano paczkę${r.name ? ` „${r.name}"` : ''} jako nową instancję.`, 'success');
      } else {
        alertDialog({
          title: 'Import nie powiódł się',
          message: r.error ?? 'nieznany błąd',
          tone: 'error'
        });
      }
    });
  }, [refreshInstances]);

  const Aurora = (
    <>
      <div className="aurora" aria-hidden>
        <span className="aurora-blob a" style={blobs.a} />
        <span className="aurora-blob b" />
        <span className="aurora-blob c" style={blobs.c} />
        <span className="aurora-blob d" />
        <div className="aurora-sweep" />
        <div className="aurora-grid" />
        <div className="aurora-stars" />
      </div>
      {showImage && (
        <div className="bg-image" aria-hidden style={{ backgroundImage: `url("${backgroundImage}")` }} />
      )}
    </>
  );

  if (accounts.length === 0) {
    return (
      <>
        {Aurora}
        <LoginScreen />
        <FeedbackHost />
      </>
    );
  }

  return (
    <>
      {Aurora}
      <UpdateBanner />
      <div className="app">
        <Sidebar />
        <div
          className="main"
          ref={mainRef}
          onScroll={(e) => {
            if (shownView.current === 'instances') listScroll.current = e.currentTarget.scrollTop;
          }}
        >
          <div key={page} className="page-body">
            {page === 'home' && <HomePage />}
            {page === 'instances' && <InstancesPage />}
            {page === 'packs' && <PacksPage />}
            {page === 'screenshots' && <ScreenshotsPage />}
            {page === 'servers' && <ServersPage />}
            {page === 'accounts' && <AccountsPage />}
            {page === 'customize' && <CustomizePage />}
            {page === 'settings' && <SettingsPage />}
          </div>
        </div>
        <StatusBar />
      </div>
      {crash && <CrashModal key={crash.instanceId + crash.logTail.length} report={crash} onClose={() => useStore.setState({ crash: null })} />}
      <CommandPalette />
      {invite && <InviteModal key={invite.link} invite={invite.invite} onClose={() => useStore.setState({ invite: null })} />}
      <FeedbackHost />
    </>
  );
}
