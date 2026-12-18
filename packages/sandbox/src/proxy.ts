// proxy.ts — le proxy filtrant que Nodal tient CÔTÉ HÔTE, pour le régime
// réseau du bac à sable sous Windows (#628, D2).
//
// En régime proxy, le conteneur a `egress deny` : il ne joint internet QUE par
// ce proxy, que Nodal lui nomme dans `HTTP(S)_PROXY` (windows-mxc.ts,
// `networkSetup`). La boucle locale de la machine lui est ouverte en direct
// (`NO_PROXY`, #1243) : ce proxy n'est pas ce qui garde les services de Nodal,
// c'est la preuve de l'appelant (#1225). Il refuse quand même les propres
// services de Nodal (runner, web, Postgres) à qui passe par lui : un client qui
// ignore `NO_PROXY` ne s'en sert pas comme d'un relais vers eux.
//
// Il écoute sur 127.0.0.1 seulement : jamais joignable depuis le réseau local.
// Le conteneur l'atteint par la boucle locale de l'hôte (`ingress.hostLoopback`).
//
// Trois chemins HTTP à filtrer, chacun par (hôte, port) de destination :
//   - requête en forme absolue (`GET http://host:port/…`) ;
//   - `CONNECT host:port` (HTTPS, wss) ;
//   - `Upgrade` websocket en clair (`ws://host:port`).
// Un refus rend 403 (un port de Nodal) ou 502 codé (un nom introuvable), en
// requête comme en tunnel.
//
// UNE SECONDE POLITIQUE, `publicOnly` (#1082) : le moteur de rendu de pages
// charge ce qu'une page écrite par un agent demande. Lui ne joint QUE
// l'internet public : aucune adresse de cette machine (le runner et le tableau
// de bord écoutent sur la boucle locale), aucune adresse privée, de lien local
// ou réservée (`isPublicAddress`). Même proxy, même résolution unique, même
// connexion à l'adresse classée : un nom qui se résout en local (rebinding) est
// refusé par son adresse, ici comme pour une commande.

import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from 'node:http';
import { BlockList, connect as netConnect, isIP, type AddressInfo, type Socket } from 'node:net';
import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';

/** Une destination de Nodal à refuser : son port, sur les adresses locales. */
export interface DeniedEndpoint {
  readonly port: number;
}

/** Les adresses IP de CETTE machine (interfaces), zone retirée, en minuscules. */
export function localAddresses(): Set<string> {
  const out = new Set<string>(['127.0.0.1', '::1']);
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) out.add(normalizeIp(i.address));
  }
  return out;
}

/**
 * Retire la zone IPv6 (`fe80::1%eth0`), les crochets, et mappe une IPv4-en-IPv6
 * vers l'IPv4, que `URL` l'ait laissée en quad pointé (`::ffff:127.0.0.1`) ou
 * canonisée en hexa (`::ffff:7f00:1`).
 */
function normalizeIp(addr: string): string {
  const a =
    addr
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] ?? '';
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (dotted) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return a;
}

/**
 * Une ADRESSE RÉSOLUE désigne-t-elle cette machine ? On décide sur l'adresse,
 * pas sur le nom (#628, P1-1) : tout 127.0.0.0/8, `::1`, l'adresse non
 * spécifiée, l'IPv4 mappée en IPv6, et chaque adresse d'interface locale
 * (IPv6 lien-local comprise). Un nom qui résout en local (`localtest.me`,
 * `127.0.0.1.nip.io`, un rebinding) tombe donc dessus par son adresse.
 */
function isLocalIp(addr: string, locals: Set<string>): boolean {
  const a = normalizeIp(addr);
  if (a === '::1' || a === '::' || a === '0.0.0.0') return true;
  if (/^127\./.test(a)) return true;
  return locals.has(a);
}

export interface NodalProxy {
  /** `http://127.0.0.1:<port>`, nommé aux commandes dans `HTTP(S)_PROXY`. */
  readonly url: string;
  /** Combien de connexions ont été refusées (pour les tests/journaux). */
  readonly refusedCount: () => number;
  /**
   * La fermeture du proxy, la même que celle du signal de qui l'a démarré
   * (`NodalProxyDeps.signal`) : chaque connexion qu'il tient est coupée et
   * l'écouteur est fermé. Rendue quand l'écouteur l'est.
   */
  close(): Promise<void>;
}

/**
 * Les plages qui ne sont pas l'internet public : cette machine, le réseau
 * local, le lien local, les plages partagées, de documentation, de test et
 * réservées (RFC 6890), en IPv4 comme en IPv6.
 */
const NOT_PUBLIC: BlockList = (() => {
  const b = new BlockList();
  const v4: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  for (const [net, prefix] of v4) b.addSubnet(net, prefix, 'ipv4');
  const v6: Array<[string, number]> = [
    ['::', 128],
    ['::1', 128],
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 10],
    ['fec0::', 10],
    ['ff00::', 8],
  ];
  for (const [net, prefix] of v6) b.addSubnet(net, prefix, 'ipv6');
  return b;
})();

/**
 * Une ADRESSE RÉSOLUE est-elle sur l'internet public ? Non pour toute plage de
 * `NOT_PUBLIC` et pour chaque adresse d'interface de cette machine (une
 * adresse publique posée sur elle sert aussi le runner en mode réseau local).
 * Une IPv4 mappée en IPv6 est jugée comme l'IPv4 qu'elle porte.
 */
export function isPublicAddress(addr: string, locals: Set<string> = localAddresses()): boolean {
  const a = normalizeIp(addr);
  const family = isIP(a);
  if (family === 0) return false;
  if (isLocalIp(a, locals)) return false;
  return !NOT_PUBLIC.check(a, family === 4 ? 'ipv4' : 'ipv6');
}

/** Ce que le proxy refuse en plus des ports de Nodal. */
export interface NodalProxyPolicy {
  /**
   * Ne joindre QUE l'internet public (`isPublicAddress`) : le moteur de rendu
   * de pages (#1082). Absent : la politique du bac à sable, qui laisse passer
   * les services locaux tiers.
   */
  readonly publicOnly?: boolean;
}

/** Ce que le proxy lit du système ; injectable pour les tests. */
export interface NodalProxyDeps {
  /** Les adresses de cette machine, relues À CHAQUE connexion. */
  readonly localAddresses?: () => Set<string>;
  /** Toutes les adresses d'un nom, dans l'ordre du résolveur. */
  readonly lookup?: (host: string) => Promise<string[]>;
  /** Ouvre une connexion vers l'amont (`net.connect` ; un test la tient ouverte). */
  readonly connect?: (port: number, address: string) => Socket;
  /**
   * La vie de celui qui démarre le proxy (#1243), à n'importe quel moment de
   * la sienne. Abattu avant le démarrage : le proxy ne commence pas. Abattu
   * pendant le démarrage : le démarrage rejette avec la raison du signal, et
   * l'écouteur est fermé. Abattu ensuite : c'est `close()`.
   */
  readonly signal?: AbortSignal;
}

const systemLookup = async (host: string): Promise<string[]> =>
  (await lookup(host, { all: true })).map((r) => r.address);

/** Le code du refus quand un nom ne se résout pas : le nom n'est jamais joint. */
export const PROXY_UNRESOLVED = 'SANDBOX_PROXY_UNRESOLVED';

/**
 * Ce qu'une connexion vers l'amont rejette quand le proxy est fermé pendant
 * qu'elle s'ouvrait. Jamais écrit à un client : il n'y en a plus.
 */
const PROXY_CLOSED = 'SANDBOX_PROXY_CLOSED';

/** Ce que le proxy tient en vie, et s'il est fermé. */
interface ProxyLife {
  readonly closed: () => boolean;
  /** Ouvre une connexion vers l'amont. */
  readonly connect: (port: number, address: string) => Socket;
  /**
   * Tient `s` jusqu'à sa fin, pour que la fermeture le coupe. Proxy déjà
   * fermé : `s` est détruit à l'arrivée.
   */
  readonly hold: (s: Socket) => void;
}

/** Ce que le proxy décide pour une destination. */
type Decision =
  | { readonly kind: 'nodal' }
  | { readonly kind: 'not-public' }
  | { readonly kind: 'unresolved' }
  | { readonly kind: 'forward'; readonly addrs: readonly string[] };

/**
 * Joint `port` sur la PREMIÈRE adresse qui répond, dans l'ordre du résolveur :
 * un hôte double pile dont l'AAAA est cassé passe par son A, le repli que Node
 * faisait quand on lui donnait le nom (#628, passe 4). Chaque adresse est déjà
 * classée non refusée ; aucune n'est re-résolue.
 *
 * Chaque tentative est tenue par le proxy (`life.hold`) : la fermeture coupe
 * aussi celle qui s'ouvre, et aucune adresse suivante n'est essayée une fois
 * le proxy fermé.
 */
function connectFirst(addrs: readonly string[], port: number, life: ProxyLife): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let i = 0;
    let last: unknown = new Error('no address to connect to');
    const next = (): void => {
      if (life.closed()) {
        reject(new Error(PROXY_CLOSED));
        return;
      }
      const addr = addrs[i++];
      if (addr === undefined) {
        reject(last);
        return;
      }
      const sock = life.connect(port, addr);
      life.hold(sock);
      // Une tentative qui échoue émet `error` puis `close` ; une tentative
      // coupée par la fermeture du proxy n'émet que `close`. Les deux passent
      // à la suite par `close`.
      const onError = (e: unknown): void => {
        last = e;
      };
      const onClose = (): void => next();
      sock.once('error', onError);
      sock.once('close', onClose);
      sock.once('connect', () => {
        sock.off('error', onError);
        sock.off('close', onClose);
        // Le socket est désormais au proxy, pas à l'appelant : un RST de
        // l'amont (service local qui plante, conteneur qui s'arrête) après la
        // réponse arrive quand l'écouteur du client HTTP est déjà retiré, et
        // sans écouteur Node lève ECONNRESET dans le processus hôte. L'erreur
        // n'est pas perdue : le socket se ferme, et chaque appelant traite la
        // fin de sa connexion (502, destruction du tunnel).
        sock.on('error', () => undefined);
        resolve(sock);
      });
    };
    next();
  });
}

/**
 * Démarre le proxy. `denied` = les ports de Nodal ; une destination locale sur
 * l'un d'eux est refusée, tout le reste passe.
 */
export async function startNodalProxy(
  denied: readonly DeniedEndpoint[],
  deps: NodalProxyDeps = {},
  policy: NodalProxyPolicy = {},
): Promise<NodalProxy> {
  const readLocals = deps.localAddresses ?? localAddresses;
  const resolveAll = deps.lookup ?? systemLookup;
  const deniedPorts = new Set(denied.map((d) => d.port));
  const signal = deps.signal;
  let refused = 0;

  // UNE fermeture (`stop`), celle que rend `close()` et celle du signal de qui
  // l'a démarré, à n'importe quel moment de sa vie : elle marque le proxy
  // fermé, coupe chaque connexion qu'il tient (acceptée, ou ouverte vers
  // l'amont) et ferme l'écouteur. Chaque gestionnaire relit `closed` après
  // chacune de ses attentes : ce qui arrive après la fermeture (une
  // résolution, une connexion amont) est rangé à l'arrivée, et rien n'est
  // écrit. Ce qui arrive après l'abandon est rangé à l'arrivée, par celui qui
  // le reçoit (#1243).
  const held = new Set<Socket>();
  let closed = false;
  let stopped: Promise<void> | undefined;
  let startStopped: (() => void) | undefined;
  const life: ProxyLife = {
    closed: () => closed,
    connect: deps.connect ?? ((port, address) => netConnect(port, address)),
    hold: (s) => {
      if (closed) {
        s.destroy();
        return;
      }
      held.add(s);
      s.once('close', () => held.delete(s));
    },
  };

  /**
   * Résout l'hôte UNE fois et décide sur ses adresses. Les adresses locales
   * sont relues ICI, à chaque connexion (#628, passe 4) : une interface apparue
   * après le démarrage du proxy (Docker, WSL, un VPN) est locale dès qu'elle
   * existe. Un nom qui ne se résout pas est REFUSÉ, jamais joint par son nom :
   * Node le résoudrait lui-même, peut-être vers 127.0.0.1.
   */
  const classify = async (host: string, port: number): Promise<Decision> => {
    const bare = host.replace(/^\[|\]$/g, '');
    let addrs: string[];
    if (isIP(bare)) {
      addrs = [bare];
    } else {
      try {
        addrs = await resolveAll(bare);
      } catch {
        addrs = [];
      }
    }
    if (addrs.length === 0) return { kind: 'unresolved' };
    if (policy.publicOnly === true) {
      const locals = readLocals();
      if (addrs.some((a) => !isPublicAddress(a, locals))) return { kind: 'not-public' };
    }
    if (deniedPorts.has(port)) {
      const locals = readLocals();
      if (addrs.some((a) => isLocalIp(a, locals))) return { kind: 'nodal' };
    }
    return { kind: 'forward', addrs };
  };

  /** Le refus d'un tunnel (CONNECT, upgrade), en clair sur la socket. */
  const tunnelRefusal = (d: Exclude<Decision, { kind: 'forward' }>, host: string): string => {
    if (d.kind === 'nodal' || d.kind === 'not-public') {
      refused++;
      return 'HTTP/1.1 403 Forbidden\r\n\r\n';
    }
    return `HTTP/1.1 502 Bad Gateway\r\n\r\n${PROXY_UNRESOLVED}: ${host}`;
  };

  const server: Server = createHttpServer((req, res) => {
    void (async () => {
      // Requête en forme absolue : `req.url` est l'URL complète.
      let target: URL;
      try {
        target = new URL(req.url ?? '');
      } catch {
        res.writeHead(400).end('bad request');
        return;
      }
      const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
      const d = await classify(target.hostname, port);
      if (closed) return;
      if (d.kind === 'nodal') {
        refused++;
        res.writeHead(403).end('nodal endpoint refused by the sandbox');
        return;
      }
      if (d.kind === 'not-public') {
        refused++;
        res.writeHead(403).end('a local or private address is refused');
        return;
      }
      if (d.kind === 'unresolved') {
        res.writeHead(502).end(`${PROXY_UNRESOLVED}: ${target.hostname}`);
        return;
      }
      let sock: Socket;
      try {
        sock = await connectFirst(d.addrs, port, life);
      } catch {
        if (!closed) res.writeHead(502).end();
        return;
      }
      if (closed) {
        sock.destroy();
        return;
      }
      const up = httpRequest(
        {
          host: target.hostname,
          port,
          method: req.method,
          path: target.pathname + target.search,
          headers: req.headers, // garde l'en-tête Host d'origine
          // La connexion déjà ouverte vers l'adresse classée : aucune résolution.
          createConnection: () => sock,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      up.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(up);
    })();
  });

  // CONNECT (HTTPS, wss) : tunnel brut.
  server.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    clientSocket.on('error', () => undefined);
    void (async () => {
      const url = req.url ?? '';
      const i = url.lastIndexOf(':');
      const host = url.slice(0, i);
      const port = Number(url.slice(i + 1)) || 443;
      const d: Decision = host ? await classify(host, port) : { kind: 'unresolved' };
      if (closed) return;
      if (d.kind !== 'forward') {
        clientSocket.end(tunnelRefusal(d, host));
        return;
      }
      let up: Socket;
      try {
        up = await connectFirst(d.addrs, port, life);
      } catch {
        if (!closed) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      if (closed) {
        up.destroy();
        return;
      }
      up.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => up.destroy());
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(clientSocket);
      clientSocket.pipe(up);
    })();
  });

  // Upgrade websocket en clair (`ws://host:port`).
  server.on('upgrade', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    clientSocket.on('error', () => undefined);
    void (async () => {
      let target: URL;
      try {
        target = new URL(req.url ?? '');
      } catch {
        clientSocket.destroy();
        return;
      }
      const port = Number(target.port) || 80;
      const d = await classify(target.hostname, port);
      if (closed) return;
      if (d.kind !== 'forward') {
        clientSocket.end(tunnelRefusal(d, target.hostname));
        return;
      }
      let up: Socket;
      try {
        up = await connectFirst(d.addrs, port, life);
      } catch {
        clientSocket.destroy();
        return;
      }
      if (closed) {
        up.destroy();
        return;
      }
      up.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => up.destroy());
      const headerLines = [
        `${req.method} ${target.pathname + target.search} HTTP/1.1`,
        ...Object.entries(req.headers).map(
          ([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`,
        ),
        '',
        '',
      ].join('\r\n');
      up.write(headerLines);
      if (head.length) up.write(head);
      up.pipe(clientSocket);
      clientSocket.pipe(up);
    })();
  });

  // Chaque connexion acceptée est tenue dès son arrivée : HTTP, et la même
  // socket quand elle devient un tunnel (CONNECT, upgrade), que
  // `closeAllConnections` ne coupe pas (mesuré, Node 26 : le tunnel reste
  // ouvert et le rappel de `close` l'attend).
  server.on('connection', (s: Socket) => life.hold(s));

  const onAbort = (): void => void stop();
  const stop = (): Promise<void> =>
    (stopped ??= new Promise<void>((resolve) => {
      closed = true;
      signal?.removeEventListener('abort', onAbort);
      for (const s of held) s.destroy();
      held.clear();
      startStopped?.();
      // Un écouteur fermé avant d'être lié ne l'est jamais ensuite : Node rend
      // ERR_SERVER_NOT_RUNNING au rappel et n'émet pas `listening` (mesuré,
      // Node 26). Le rappel arrive dans les deux cas.
      server.close(() => resolve());
    }));

  if (signal?.aborted) throw signal.reason;
  signal?.addEventListener('abort', onAbort, { once: true });
  await new Promise<void>((resolve, reject) => {
    // Seul le signal peut fermer le proxy avant qu'il ne soit rendu.
    startStopped = () => reject(signal?.reason);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  startStopped = undefined;
  // Abattu entre l'écoute et ici : fermé, et le démarrage le dit.
  if (closed) {
    await stopped;
    throw signal?.reason;
  }
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    refusedCount: () => refused,
    close: stop,
  };
}
