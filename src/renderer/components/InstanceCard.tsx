import { useState } from 'react';
import { Star, ChevronRight, Clock, Gamepad2, Globe, Download } from 'lucide-react';
import { LaunchButton } from './LaunchButton';
import { usePick } from '../store';
import { useLaunch } from '../hooks/useLaunch';
import { InstanceIcon } from './InstanceIcon';
import { alertDialog, showToast } from '../ui/feedback';
import { formatPlaytime } from '../format';
import type { Instance } from '../../shared/types';

export function InstanceCard({
  instance,
  onOpen,
  morph = false
}: {
  instance: Instance;
  onOpen: () => void;
  /** Carries the shared-element names for the card ↔ detail transition. */
  morph?: boolean;
}) {
  const { refreshInstances } = usePick('refreshInstances');
  const { isLaunching, isRunning, launch, stop } = useLaunch(instance);
  const [dragOver, setDragOver] = useState(false);
  const playtime = formatPlaytime(instance.playtimeMs);

  const togglePin = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await window.api.instances.update(instance.id, { pinned: !instance.pinned });
    await refreshInstances();
  };

  // Drag & drop local files: .jar -> mods, .zip -> resourcepacks.
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files) as Array<File & { path?: string }>;
    const paths = files.map((f) => f.path).filter(Boolean) as string[];
    const jars = paths.filter((p) => /\.jar$/i.test(p));
    const zips = paths.filter((p) => /\.zip$/i.test(p));
    if (jars.length === 0 && zips.length === 0) {
      showToast('Upuść pliki .jar (mody) lub .zip (resource packi).', 'info');
      return;
    }
    try {
      const added: string[] = [];
      if (jars.length) {
        await window.api.mods.addLocal(instance.id, 'mod', jars);
        added.push(`${jars.length} × mod`);
      }
      if (zips.length) {
        await window.api.mods.addLocal(instance.id, 'resourcepack', zips);
        added.push(`${zips.length} × resource pack`);
      }
      showToast(`Dodano do „${instance.name}": ${added.join(', ')}.`, 'success');
    } catch (err) {
      alertDialog({ message: (err as Error).message, tone: 'error' });
    }
  };

  return (
    <div
      className={`instance-card clickable ${isLaunching ? 'launching' : ''} ${dragOver ? 'drag-over' : ''}`}
      data-flip={instance.id}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen();
      }}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={handleDrop}
    >
      {dragOver && (
        <div className="card-drop">
          <Download size={18} /> Upuść .jar / .zip, aby dodać
        </div>
      )}
      <button
        className={`card-pin ${instance.pinned ? 'pinned' : ''}`}
        title={instance.pinned ? 'Odepnij' : 'Przypnij na górę'}
        onClick={togglePin}
      >
        <Star size={16} fill={instance.pinned ? 'currentColor' : 'none'} />
      </button>
      <ChevronRight size={20} className="card-chevron" />
      <InstanceIcon instance={instance} morph={morph} />
      <div className="instance-name">{instance.name}</div>
      <div className="instance-meta">
        <span className="tag">{instance.mcVersion}</span>
        <span className={`tag ${instance.loader}`}>{instance.loader}</span>
        <span className="tag">{instance.ramMb} MB</span>
      </div>
      {(playtime || instance.sessions || instance.serverAddress) && (
        <div className="instance-stats">
          {playtime && (
            <span title="Czas gry">
              <Clock size={13} /> {playtime}
            </span>
          )}
          {instance.sessions ? (
            <span title="Liczba uruchomień">
              <Gamepad2 size={13} /> {instance.sessions}×
            </span>
          ) : null}
          {instance.serverAddress && (
            <span title={`Auto-dołączanie: ${instance.serverAddress}`}>
              <Globe size={13} />
            </span>
          )}
        </div>
      )}
      <div className="card-actions">
        <LaunchButton isLaunching={isLaunching} isRunning={isRunning} onPlay={() => launch()} onStop={stop} />
      </div>
    </div>
  );
}
