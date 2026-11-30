/**
 * Réception côté client : ordre, dédoublonnage et détection de trous. Aucune dépendance (ni Node, ni DOM, ni
 * framework) : utilisable tel quel dans le front (Angular, etc.) comme dans les tests.
 *
 * Pourquoi : Mercure livre « au moins une fois » et, après un échec de publication, une reprise peut inverser deux
 * événements. Le client doit donc se fier à `seq` (un compteur par `scope`), pas à l'ordre d'arrivée.
 *
 *   const feed = new EventOrderer<EventEnvelope>({
 *     onEvent: (e) => store.apply(e),
 *     onGap: async (scope, afterSeq) => {
 *       const { events } = await api.get(`/api/tables/${id}/events?afterSeq=${afterSeq}`);
 *       events.forEach((e) => feed.push(e));            // comble le trou
 *     },
 *   });
 *   // À l'ouverture : charger l'historique (paginer tant que hasMore), puis initialiser la séquence.
 *   const snapshot = await api.get(`/api/tables/${id}/events?afterSeq=0`);
 *   snapshot.events.forEach((e) => feed.push(e));
 *   source.onmessage = (m) => feed.push(JSON.parse(m.data));
 *
 * Une portée jamais vue est supposée commencer à 1 : un premier événement « tardif » (seq 57) est mis en attente et
 * déclenche `onGap(scope, 0, 56)`, donc un rechargement, plutôt que de perdre silencieusement les précédents.
 * Si tu ne veux pas l'historique (ex. notifications), initialise avec `seed(scope, dernierSeqConnu)`.
 */

export interface OrderedEvent {
  eventId: string;
  scope: string;
  seq: number;
}

export interface EventOrdererOptions<E extends OrderedEvent> {
  /** Appelé une fois par événement, dans l'ordre strict de `seq`, sans doublon. */
  onEvent: (event: E) => void;
  /**
   * Appelé quand des événements manquent entre `afterSeq` (dernier reçu) et `untilSeq` (dernier manquant).
   * À toi de recharger depuis l'API puis de repasser les événements à `push()`. Rappelé tant que le trou persiste.
   */
  onGap: (scope: string, afterSeq: number, untilSeq: number) => void;
  /** Attente avant de déclarer un trou (un événement en retard arrive souvent de lui-même). Défaut : 1500 ms. */
  gapTimeoutMs?: number;
  /** Au-delà de ce nombre d'événements en attente pour une portée, le trou est déclaré tout de suite. Défaut : 200. */
  maxBuffered?: number;
  /** Planificateur injectable (tests). Renvoie une fonction d'annulation. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export type PushResult = 'delivered' | 'buffered' | 'duplicate';

interface ScopeState<E> {
  /** Dernier `seq` livré ou supposé connu (`seed`). 0 = rien reçu : on attend l'événement 1. */
  last: number;
  pending: Map<number, E>;
  cancelTimer: (() => void) | null;
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

export class EventOrderer<E extends OrderedEvent> {
  private readonly scopes = new Map<string, ScopeState<E>>();
  private readonly gapTimeoutMs: number;
  private readonly maxBuffered: number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;

  constructor(private readonly opts: EventOrdererOptions<E>) {
    this.gapTimeoutMs = opts.gapTimeoutMs ?? 1500;
    this.maxBuffered = opts.maxBuffered ?? 200;
    this.schedule = opts.schedule ?? defaultSchedule;
  }

  private state(scope: string): ScopeState<E> {
    let s = this.scopes.get(scope);
    if (!s) {
      s = { last: 0, pending: new Map(), cancelTimer: null };
      this.scopes.set(scope, s);
    }
    return s;
  }

  /** Dernier `seq` livré pour cette portée (undefined si la portée n'est pas suivie). */
  lastSeq(scope: string): number | undefined {
    return this.scopes.get(scope)?.last;
  }

  /** Indique que tout jusqu'à `lastSeq` est déjà connu (ex. après le chargement d'un instantané). */
  seed(scope: string, lastSeq: number): void {
    const s = this.state(scope);
    if (lastSeq > s.last) {
      s.last = lastSeq;
      for (const seq of [...s.pending.keys()]) if (seq <= lastSeq) s.pending.delete(seq);
      this.drain(scope, s);
    }
  }

  push(event: E): PushResult {
    const s = this.state(event.scope);

    if (event.seq <= s.last) return 'duplicate';
    if (event.seq === s.last + 1) {
      s.last = event.seq;
      this.opts.onEvent(event);
      this.drain(event.scope, s);
      return 'delivered';
    }

    // Trou : l'événement est mis en attente.
    if (s.pending.has(event.seq)) return 'duplicate';
    s.pending.set(event.seq, event);
    if (s.pending.size > this.maxBuffered) this.reportGap(event.scope, s);
    else this.armTimer(event.scope, s);
    return 'buffered';
  }

  /** Oublie une portée (ou tout) : à appeler en quittant une table. */
  reset(scope?: string): void {
    for (const [name, s] of this.scopes) {
      if (scope !== undefined && name !== scope) continue;
      s.cancelTimer?.();
      this.scopes.delete(name);
    }
  }

  dispose(): void {
    this.reset();
  }

  /** Livre les événements en attente devenus consécutifs, puis ajuste le minuteur de trou. */
  private drain(scope: string, s: ScopeState<E>): void {
    for (;;) {
      const next = s.pending.get(s.last + 1);
      if (!next) break;
      s.pending.delete(next.seq);
      s.last = next.seq;
      this.opts.onEvent(next);
    }
    if (s.pending.size === 0) {
      s.cancelTimer?.();
      s.cancelTimer = null;
    } else {
      this.armTimer(scope, s);
    }
  }

  private armTimer(scope: string, s: ScopeState<E>): void {
    if (s.cancelTimer) return;
    s.cancelTimer = this.schedule(() => {
      s.cancelTimer = null;
      if (s.pending.size > 0) this.reportGap(scope, s);
    }, this.gapTimeoutMs);
  }

  private reportGap(scope: string, s: ScopeState<E>): void {
    const lowestPending = Math.min(...s.pending.keys());
    this.opts.onGap(scope, s.last, lowestPending - 1);
    // Le trou peut persister (rechargement échoué) : on réessaie tant qu'il n'est pas comblé.
    s.cancelTimer?.();
    s.cancelTimer = null;
    this.armTimer(scope, s);
  }
}
