import { useState } from 'react';
import { Play, Square, Loader2, Terminal, SlidersHorizontal, FolderOpen, Trash2, Download, Plus, MapPinned } from 'lucide-react';
import { WorldMapModal } from './WorldMapModal';
import { usePick, useStore } from '../store';
import { LoaderIcon } from './InstanceIcon';
import { plural } from '../format';
import { CreateServerModal } from './CreateServerModal';
import { ServerConsoleModal } from './ServerConsoleModal';
import { ServerPropsModal } from './ServerPropsModal';
import { confirmDialog, alertDialog, showToast } from '../ui/feedback';
import type { ServerInstance } from '../../shared/types';

function ServerCard({
  server,
  onConsole,
  onProps
}: {
  server: ServerInstance;
  onConsole: () => void;
  onProps: () => void;
}) {
  const { refreshServers } = usePick('refreshServers');
  const status = useStore((s) => s.serverStatus[server.id]);
  const [dragOver, setDragOver] = useState(false);
  const [showMap, setShowMap] = useState(false);
  const state = status?.state ?? 'stopped';
  const stopping = state === 'stopping';
  const running = state === 'running' || state === 'starting' || stopping;

  const supportsMods = server.loader !== 'vanilla';

  const toggle = () => {
    if (running) window.api.servers.stop(server.id);
    else
      window.api.servers
        .start(server.id)
        .catch((e) => alertDialog({ message: (e as Error).message, tone: 'error' }));
  };

  const handleDelete = async () => {
    const ok = await confirmDialog({
      title: 'Usunąć serwer?',
      message: `Cały folder serwera „${server.name}" (świat, configi, mody) przepadnie bezpowrotnie.`,
      danger: true,
      confirmLabel: 'Usuń serwer'
    });
    if (!ok) return;
    try {
      await window.api.servers.delete(server.id);
    } catch (e) {
      alertDialog({ message: (e as Error).message, tone: 'error' });
    }
    await refreshServers();
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const jars = (Array.from(e.dataTransfer.files) as Array<File & { path?: string }>)
      .map((f) => f.path)
      .filter((p): p is string => !!p && /\.jar$/i.test(p));
    if (jars.length === 0) return;
    if (!supportsMods) {
      showToast('Mody dodasz tylko na serwerze Fabric / Forge / NeoForge (Vanilla ich nie wczyta).', 'info');
      return;
    }
    try {
      await window.api.servers.addMods(server.id, jars);
    } catch (err) {
      alertDialog({ message: (err as Error).message, tone: 'error' });
      return;
    }
    showToast(`Dodano ${jars.length} mod(ów) do serwera „${server.name}".`, 'success');
  };

  return (
    <div
      className={`instance-card ${dragOver ? 'drag-over' : ''}`}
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
          <Download size={18} /> Upuść .jar (mody serwera)
        </div>
      )}
      <div className={`instance-icon ${server.loader}`}>
        <LoaderIcon loader={server.loader} />
      </div>
      <div className="instance-name">
        <span className={`console-dot ${running ? 'on' : 'off'}`} /> {server.name}
      </div>
      <div className="instance-meta">
        <span className="tag">{server.mcVersion}</span>
        <span className={`tag ${server.loader}`}>{server.loader}</span>
        <span className="tag">:{server.port}</span>
        <span className="tag">{server.ramMb} MB</span>
      </div>
      <div className="card-actions">
        <button className={running ? 'danger' : 'primary'} onClick={toggle} disabled={stopping}>
          {stopping ? (
            <>
              <Loader2 size={16} className="spin" /> Zatrzymuję…
            </>
          ) : state === 'starting' ? (
            <>
              <Loader2 size={16} className="spin" /> Startuje…
            </>
          ) : running ? (
            <>
              <Square size={14} fill="currentColor" /> Zatrzymaj
            </>
          ) : (
            <>
              <Play size={16} fill="currentColor" /> Uruchom
            </>
          )}
        </button>
        <div className="card-icons">
          <button onClick={onConsole} title="Konsola">
            <Terminal size={16} />
          </button>
          <button onClick={onProps} title="Ustawienia (server.properties)">
            <SlidersHorizontal size={16} />
          </button>
          <button onClick={() => setShowMap(true)} title="Mapa świata">
            <MapPinned size={16} />
          </button>
          <button onClick={() => window.api.servers.openFolder(server.id)} title="Otwórz folder">
            <FolderOpen size={16} />
          </button>
          <button className="danger" onClick={handleDelete} title="Usuń serwer">
            <Trash2 size={16} />
          </button>
        </div>
      </div>
      {showMap && (
        <WorldMapModal target={{ kind: 'server', serverId: server.id }} title={server.name} onClose={() => setShowMap(false)} />
      )}
    </div>
  );
}

export function ServersPage() {
  const { servers } = usePick('servers');
  const [showCreate, setShowCreate] = useState(false);
  const [consoleFor, setConsoleFor] = useState<ServerInstance | null>(null);
  const [propsFor, setPropsFor] = useState<ServerInstance | null>(null);

  return (
    <>
      <div className="page-header">
        <div>
          <div className="page-title">Serwery</div>
          <div className="page-subtitle">
            {servers.length === 0
              ? 'Postaw własny serwer Minecraft (Vanilla, Fabric, Forge lub NeoForge) w kilka chwil.'
              : `${servers.length} ${plural(servers.length, 'serwer', 'serwery', 'serwerów')}`}
          </div>
        </div>
        <div className="header-actions">
          <button className="primary" onClick={() => setShowCreate(true)}>
            <Plus size={16} /> Nowy serwer
          </button>
        </div>
      </div>

      {servers.length === 0 ? (
        <div className="empty">
          <h2>Brak serwerów</h2>
          <p>
            Stwórz serwer — launcher pobierze pliki serwera, zaakceptuje EULA i pozwoli
            zarządzać nim z konsoli. Na Fabricu / Forge / NeoForge dorzucisz mody (przeciągnij .jar na
            kartę).
          </p>
          <div className="empty-actions">
            <button className="primary" onClick={() => setShowCreate(true)}>
              <Plus size={16} /> Stwórz serwer
            </button>
          </div>
        </div>
      ) : (
        <div className="instance-grid">
          {servers.map((srv) => (
            <ServerCard
              key={srv.id}
              server={srv}
              onConsole={() => setConsoleFor(srv)}
              onProps={() => setPropsFor(srv)}
            />
          ))}
        </div>
      )}

      {showCreate && <CreateServerModal onClose={() => setShowCreate(false)} />}
      {consoleFor && <ServerConsoleModal server={consoleFor} onClose={() => setConsoleFor(null)} />}
      {propsFor && <ServerPropsModal server={propsFor} onClose={() => setPropsFor(null)} />}
    </>
  );
}
