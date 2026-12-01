/**
 * Minimal hook runtime and SDK mocks for shallow-rendering the settings screen under `node --test`.
 * This is not a React renderer: it implements only the hooks the screen uses, records SDK calls,
 * and lets tests drive re-renders, subscription pushes and RPC resolutions deterministically.
 */

type Deps = readonly unknown[] | undefined;

interface StateCell { kind: "state"; value: unknown }
interface RefCell { kind: "ref"; ref: { current: unknown } }
interface MemoCell { kind: "memo"; value: unknown; deps: Deps }
interface EffectCell {
  kind: "effect";
  deps: Deps;
  cleanup: (() => void) | null;
  pending: (() => void) | null;
  queued: boolean;
}
type Cell = StateCell | RefCell | MemoCell | EffectCell;

export class ComponentInstance {
  readonly cells: Cell[] = [];
  cursor = 0;
  private readonly effectQueue: EffectCell[] = [];

  queueEffect(cell: EffectCell): void {
    this.effectQueue.push(cell);
  }

  flushEffects(): void {
    while (this.effectQueue.length > 0) {
      const cell = this.effectQueue.shift()!;
      cell.queued = false;
      if (cell.cleanup) {
        cell.cleanup();
        cell.cleanup = null;
      }
      const cleanup = cell.pending ? cell.pending() : undefined;
      cell.pending = null;
      cell.cleanup = typeof cleanup === "function" ? cleanup : null;
    }
  }

  unmount(): void {
    for (const cell of this.cells) {
      if (cell.kind === "effect" && cell.cleanup) {
        cell.cleanup();
        cell.cleanup = null;
      }
    }
  }
}

let current: ComponentInstance | null = null;

function instance(): ComponentInstance {
  if (!current) throw new Error("hook called outside of a render");
  return current;
}

function depsChanged(prev: Deps, next: Deps): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  return next.some((value, index) => !Object.is(value, prev[index]));
}

export function useState<T>(initial: T | (() => T)): [T, (value: T | ((prev: T) => T)) => void] {
  const inst = instance();
  const index = inst.cursor++;
  let cell = inst.cells[index] as StateCell | undefined;
  if (!cell) {
    cell = { kind: "state", value: typeof initial === "function" ? (initial as () => T)() : initial };
    inst.cells[index] = cell;
  }
  const stateCell = cell;
  const setState = (value: T | ((prev: T) => T)): void => {
    stateCell.value = typeof value === "function" ? (value as (prev: T) => T)(stateCell.value as T) : value;
  };
  return [stateCell.value as T, setState];
}

export function useRef<T>(initial: T): { current: T } {
  const inst = instance();
  const index = inst.cursor++;
  let cell = inst.cells[index] as RefCell | undefined;
  if (!cell) {
    cell = { kind: "ref", ref: { current: initial } };
    inst.cells[index] = cell;
  }
  return cell.ref as { current: T };
}

export function useMemo<T>(factory: () => T, deps: Deps): T {
  const inst = instance();
  const index = inst.cursor++;
  let cell = inst.cells[index] as MemoCell | undefined;
  if (!cell || depsChanged(cell.deps, deps)) {
    cell = { kind: "memo", value: factory(), deps };
    inst.cells[index] = cell;
  }
  return cell.value as T;
}

export function useCallback<T>(fn: T, deps: Deps): T {
  return useMemo(() => fn, deps);
}

export function useEffect(effect: () => void | (() => void), deps: Deps): void {
  const inst = instance();
  const index = inst.cursor++;
  let cell = inst.cells[index] as EffectCell | undefined;
  if (!cell) {
    cell = { kind: "effect", deps: undefined, cleanup: null, pending: null, queued: false };
    inst.cells[index] = cell;
  }
  if (depsChanged(cell.deps, deps)) {
    cell.pending = effect;
    cell.deps = deps;
    if (!cell.queued) {
      cell.queued = true;
      inst.queueEffect(cell);
    }
  }
}

export interface RenderHandle {
  tree: unknown;
  rerender: () => unknown;
  instance: ComponentInstance;
}

/** Calls the component as a plain function with the mock hook runtime and flushes its effects. */
export function renderComponent(component: (props: any) => unknown, props: any): RenderHandle {
  const instance = new ComponentInstance();
  const render = (): unknown => {
    const previous = current;
    current = instance;
    instance.cursor = 0;
    try {
      return component(props);
    } finally {
      current = previous;
      instance.flushEffects();
    }
  };
  return { tree: render(), rerender: render, instance };
}

/* ---------------------------------- SDK mocks ---------------------------------- */

export interface RpcCall { name: string; input: any }
export interface SubscriptionInputLog { name: string; input: any }
export interface ToastRecord { message: string; variant?: string }

export const clientMocks = {
  settings: null as any,
  subscriptionStatus: "live" as "live" | "closed" | "error" | "connecting",
  subscriptionError: null as Error | null,
  rpcImpls: new Map<string, (input: any) => Promise<unknown>>(),
  rpcCalls: [] as RpcCall[],
  subscriptionInputs: [] as SubscriptionInputLog[],
  subscriptionCallbacks: new Map<string, (event: any) => void>(),
  toasts: [] as ToastRecord[],
};

const rpcFns = new Map<string, (input: any) => Promise<unknown>>();

/** Stable per-contract function identity, mirroring the real SDK so effect deps stay stable. */
export function useRpc(contract: { name: string }): (input: any) => Promise<unknown> {
  let fn = rpcFns.get(contract.name);
  if (!fn) {
    fn = async (input: any): Promise<unknown> => {
      clientMocks.rpcCalls.push({ name: contract.name, input });
      const impl = clientMocks.rpcImpls.get(contract.name);
      if (!impl) throw new Error(`no mock implementation for rpc ${contract.name}`);
      return impl(input);
    };
    rpcFns.set(contract.name, fn);
  }
  return fn;
}

export function useSettings(_definition: unknown): any {
  return clientMocks.settings;
}

export function useSubscription(
  contract: { name: string },
  input: any,
  onEvent: (event: any) => void,
): { status: string; error: Error | null } {
  clientMocks.subscriptionCallbacks.set(contract.name, onEvent);
  const log = clientMocks.subscriptionInputs;
  const last = log[log.length - 1];
  if (!last || last.name !== contract.name || JSON.stringify(last.input) !== JSON.stringify(input)) {
    log.push({ name: contract.name, input });
  }
  return { status: clientMocks.subscriptionStatus, error: clientMocks.subscriptionError };
}

export function useToast(): { show: (message: string, options?: { variant?: string }) => void; error: (message: string) => void } {
  return {
    show: (message, options) => {
      clientMocks.toasts.push({ message, ...(options?.variant ? { variant: options.variant } : {}) });
    },
    error: (message) => {
      clientMocks.toasts.push({ message, variant: "error" });
    },
  };
}

/* ---------------------------------- element tree ---------------------------------- */

export interface TestElement {
  type: unknown;
  props: Record<string, any>;
  key: unknown;
}

export function isElement(node: unknown): node is TestElement {
  return typeof node === "object" && node !== null && "type" in node && "props" in node;
}

export function walkElements(node: unknown, visit: (element: TestElement) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit);
    return;
  }
  if (!isElement(node)) return;
  visit(node);
  walkElements(node.props.children, visit);
  // Slot props render ReactNode outside `children` (e.g. SettingsSection.trailing / info).
  if (node.props.trailing !== undefined) walkElements(node.props.trailing, visit);
  if (node.props.info !== undefined) walkElements(node.props.info, visit);
}

export function findByTestId(tree: unknown, testID: string): TestElement | null {
  let found: TestElement | null = null;
  walkElements(tree, (element) => {
    if (!found && element.props.testID === testID) found = element;
  });
  return found;
}

export function findAllByType(tree: unknown, type: string): TestElement[] {
  const found: TestElement[] = [];
  walkElements(tree, (element) => {
    if (element.type === type) found.push(element);
  });
  return found;
}

export function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (isElement(node)) {
    let text = textContent(node.props.children);
    if (node.props.info !== undefined) text += textContent(node.props.info);
    if (node.props.trailing !== undefined) text += textContent(node.props.trailing);
    return text;
  }
  return "";
}
