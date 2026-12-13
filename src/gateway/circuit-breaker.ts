import { meter } from '@lib-infrastructure/observability';
import type { Instance } from './discovery/types';

export const defaults = { failureThreshold: 5, openMs: 30_000 };
export const stateValues = { closed: 0, 'half-open': 1, open: 2 };
export type CircuitState = keyof typeof stateValues;

export class CircuitBreaker {
  state: CircuitState = 'closed';
  private failures = 0;
  private retryAt = 0;
  private generation = 0;

  constructor(
    readonly service: string,
    private readonly config: typeof defaults,
    private readonly transition: (from: CircuitState, to: CircuitState) => void,
    private readonly now: () => number = () => performance.now(),
    readonly endpoint = '',
  ) {}

  get retryMs(): number {
    if (this.state === 'closed') return 0;
    if (this.state === 'half-open') return 1_000;
    return Math.max(0, this.retryAt - this.now());
  }

  acquire(): ((healthy: boolean) => void) | undefined {
    if (this.state === 'half-open') return undefined;
    if (this.state === 'open') {
      if (this.retryMs > 0) return undefined;
      this.change('half-open');
    }
    const generation = this.generation;
    let settled = false;
    return (healthy) => {
      // Late responses from before opening or duplicate settlements must never alter breaker state.
      if (settled || generation !== this.generation) return;
      settled = true;
      if (healthy) {
        this.failures = 0;
        if (this.state === 'half-open') {
          this.retryAt = 0;
          this.change('closed');
        }
      } else if (this.state === 'half-open' || ++this.failures >= this.config.failureThreshold) {
        this.retryAt = this.now() + this.config.openMs;
        this.change('open');
      }
    };
  }

  private change(to: CircuitState): void {
    const from = this.state;
    this.state = to;
    this.generation++;
    this.transition(from, to);
  }
}

export function retryAfterSeconds(retryMs: number): string {
  return String(Number.isFinite(retryMs) ? Math.max(1, Math.ceil(retryMs / 1000)) : 1);
}

export interface CircuitRegistryOptions {
  config?: typeof defaults;
  now?: () => number;
  log?: (message: string) => void;
}

export class CircuitRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private activeIds?: Set<string>;
  private readonly metrics = meter('api-gateway');
  private readonly transitions = this.metrics.createCounter('pm_circuit_transitions_total');
  private readonly rejected = this.metrics.createCounter('pm_circuit_rejected_total');
  private readonly config: typeof defaults;
  private readonly now?: () => number;
  private readonly log?: (message: string) => void;

  constructor(options: CircuitRegistryOptions = {}) {
    this.config = options.config ?? defaults;
    this.now = options.now;
    this.log = options.log;
    this.metrics.createObservableGauge('pm_circuit_state').addCallback((result) => {
      for (const [instance, breaker] of this.breakers) {
        result.observe(stateValues[breaker.state], { service: breaker.service, instance });
      }
    });
  }

  retainInstances(ids: Set<string>): void {
    this.activeIds = new Set(ids);
    for (const id of this.breakers.keys()) {
      if (!this.activeIds.has(id)) this.breakers.delete(id);
    }
  }

  get(instance: Instance): CircuitBreaker {
    const endpoint = `${instance.host}:${instance.port}`;
    if (this.activeIds !== undefined && !this.activeIds.has(instance.id)) {
      return new CircuitBreaker(instance.service, this.config, () => undefined, this.now, endpoint);
    }
    let breaker = this.breakers.get(instance.id);
    if (!breaker || breaker.service !== instance.service || breaker.endpoint !== endpoint) {
      breaker = new CircuitBreaker(
        instance.service,
        this.config,
        (from, to) => {
          this.transitions.add(1, { service: instance.service, to });
          this.log?.(JSON.stringify({ event: 'circuit_transition', service: instance.service, instance: instance.id, from, to }));
        },
        this.now,
        endpoint,
      );
      this.breakers.set(instance.id, breaker);
    }
    return breaker;
  }

  recordRejected(service: string): void {
    this.rejected.add(1, { service });
  }
}
