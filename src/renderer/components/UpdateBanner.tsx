import { Sparkles } from 'lucide-react';
import { usePick } from '../store';
import { useLinger } from '../hooks/useLinger';

/** Floating banner shown when a launcher update has finished downloading. */
export function UpdateBanner() {
  const { updateStatus, updateDismissed, dismissUpdate } = usePick('updateStatus', 'updateDismissed', 'dismissUpdate');
  const ready = updateStatus?.state === 'ready' && !updateDismissed ? updateStatus : null;
  const [shown, leaving] = useLinger(ready, 220);
  if (!shown || shown.state !== 'ready') return null;

  return (
    <div className={`update-banner ${leaving ? 'leaving' : ''}`}>
      <Sparkles size={18} className="update-banner-icon" />
      <span className="update-banner-text">
        Nowa wersja <strong>{shown.version}</strong> jest gotowa do zainstalowania.
      </span>
      <div className="update-banner-actions">
        <button className="primary" onClick={() => window.api.updates.install()}>
          Uruchom ponownie i zaktualizuj
        </button>
        <button className="ghost" onClick={dismissUpdate}>
          Później
        </button>
      </div>
    </div>
  );
}
