/**
 * Faithful DOM host doubles for the dsh-orchestrator real-browser UI gate
 * (dispatch 82-B2, G6). REAL react + react-dom + real DOM; the plugin's client
 * components (settings-screen.tsx / supplier-manager.tsx) run UNMODIFIED.
 *
 * PROVENANCE / VERSION: rendered semantics verified against the installed Paseo
 * 0.22.2 desktop web bundle (D:\software\Paseo\resources\app-dist\_expo\static\js\web):
 *  - PageLayout: container {flex:1, backgroundColor:surface0}; ScrollView {flex:1}
 *    carrying the passed testID (settings-detail-scroll-body); content
 *    {padding:spacing[4], paddingTop:spacing[6], width:100%, maxWidth:720/1080,
 *    alignSelf:center}; header row above the scroll body.
 *  - SettingsCard: Children.toArray over DIRECT children, one wrapper View per
 *    child, rowBorder on all but the first (repo ui-doubles provenance, 0.22.1).
 *  - SettingsInput: host FormTextInput is UNCONTROLLED (initialValue) with
 *    focus/blur/getText/replaceText; replaceText sets the native value WITHOUT
 *    firing onChangeText.
 *  - SettingsAction: host Button variant outline carrying actionLabel.
 *  - Row error text renders with accessibilityRole="alert".
 *  - react-native primitives render with RN base styles (View: flex column,
 *    alignItems stretch, flexShrink 0, border-box; flex:N → grow N / shrink 1 /
 *    basis 0%; Text numberOfLines → line clamp; Pressable → role/aria + onPress;
 *    Switch → role=switch aria-checked; TextInput controlled value/onChangeText).
 *
 * RPC calls bridge to the Node driver (real SupplierStore) over HTTP; useSettings
 * is a faithful reactive document store; useSubscription reports a live stream.
 */
import {
  Children,
  createElement,
  forwardRef,
  isValidElement,
  useCallback,
  useImperativeHandle,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";

// ---------------------------------------------------------------------------
// Fixture root state
// ---------------------------------------------------------------------------

class Emitter {
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  emit() { for (const listener of [...this.listeners]) listener(); }
}

export type ToastEntry = { id: number; message: string; variant: string };

export const fixture = {
  rpcCalls: [] as { name: string; input: unknown }[],
  rpcPending: 0,
  rpcEmitter: new Emitter(),
  toasts: [] as ToastEntry[],
  toastEmitter: new Emitter(),
  settingsStores: new Map<string, SettingsStore>(),
  settingsEmitter: new Emitter(),
  subscriptionHandlers: new Map<string, Set<(event: any) => void>>(),
  copiedTexts: [] as string[],
  revisionSeq: 0,
};
(globalThis as any).window.fixture = fixture;

let toastSeq = 0;
export const toastApi = {
  show(message: string, options?: { variant?: string }) {
    fixture.toasts = [...fixture.toasts, { id: ++toastSeq, message, variant: options?.variant ?? "default" }];
    fixture.toastEmitter.emit();
  },
  error(message: string) {
    fixture.toasts = [...fixture.toasts, { id: ++toastSeq, message, variant: "error" }];
    fixture.toastEmitter.emit();
  },
};
export function useToast() { return toastApi; }

export function ToastHost() {
  const toasts = useSyncExternalStore(fixture.toastEmitter.subscribe, () => fixture.toasts);
  return (
    <div data-toast-host style={{ position: "fixed", right: 16, bottom: 16, display: "flex", flexDirection: "column", gap: 8, zIndex: 900 }}>
      {toasts.map((toast) => (
        <div key={toast.id} role="alert" data-toast-variant={toast.variant}
          style={{ maxWidth: 460, padding: "10px 14px", borderRadius: 8, backgroundColor: toast.variant === "error" ? "#fdecea" : "#e8f5e9", color: "#222", border: "1px solid #ccc", whiteSpace: "pre-wrap" }}>
          {toast.message}
        </div>
      ))}
    </div>
  );
}

export async function copyText(text: string): Promise<void> {
  fixture.copiedTexts.push(text);
}

// ---------------------------------------------------------------------------
// @getpaseo/plugin root entry
// ---------------------------------------------------------------------------

const RPC_NAME = /^[a-z][a-z0-9._-]*$/;
export function defineRpc(definition: any) {
  const name = definition.name.trim();
  if (!RPC_NAME.test(name)) throw new Error(`Invalid plugin RPC method: ${definition.name}`);
  return { ...definition, name };
}
export function defineSubscription(definition: any) {
  const name = definition.name.trim();
  if (!RPC_NAME.test(name)) throw new Error(`Invalid plugin subscription: ${definition.name}`);
  return { ...definition, name };
}
export function defineSettings(definition: any) {
  if (!/^[a-z][a-z0-9_-]*$/.test(definition.id)) throw new Error("Invalid settings ID");
  if (definition.scope !== "host" && definition.scope !== "device") throw new Error("Invalid settings scope");
  if (!Number.isSafeInteger(definition.version) || definition.version < 1) throw new Error("Invalid settings version");
  return definition;
}

// ---------------------------------------------------------------------------
// useRpc: HTTP bridge to the Node driver (real SupplierStore behind it)
// ---------------------------------------------------------------------------

export function useRpc(contract: { name: string }) {
  return useCallback(async (input?: any) => {
    fixture.rpcCalls.push({ name: contract.name, input });
    fixture.rpcPending += 1;
    fixture.rpcEmitter.emit();
    try {
      const response = await fetch("/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: contract.name, input: input ?? {} }),
      });
      const payload = await response.json();
      if (!payload.ok) throw new Error(payload.error ?? "RPC 调用失败");
      return payload.result;
    } finally {
      fixture.rpcPending -= 1;
      fixture.rpcEmitter.emit();
    }
  }, [contract.name]);
}

export function useSubscription(contract: { name: string }, _input: unknown, onEvent: (event: any) => void) {
  let set = fixture.subscriptionHandlers.get(contract.name);
  if (!set) { set = new Set(); fixture.subscriptionHandlers.set(contract.name, set); }
  set.add(onEvent);
  return { status: "live" as const };
}

// ---------------------------------------------------------------------------
// useSettings: faithful reactive settings document store
// ---------------------------------------------------------------------------

export class SettingsStore {
  status: "loading" | "ready" | "error" | "invalid" = "loading";
  values: any = null;
  revision = "";
  error: string | null = null;
  saving = false;
  saveError: string | null = null;
  private defaults: any;
  private snap: any;
  constructor(private def: any) {
    this.defaults = def.schema.parse({});
    this.rebuild();
  }
  private rebuild() {
    this.snap = {
      status: this.status,
      ...(this.status === "ready" ? { values: this.values, revision: this.revision } : {}),
      ...(this.status === "invalid" || this.status === "error" ? { error: this.error ?? "", revision: this.revision } : {}),
      saving: this.saving,
      saveError: this.saveError,
      save: this.save,
      reset: this.reset,
      reload: this.reload,
    };
  }
  private changed() { this.rebuild(); fixture.settingsEmitter.emit(); }
  subscribe = (listener: () => void) => fixture.settingsEmitter.subscribe(listener);
  getSnapshot = () => this.snap;
  load() {
    this.values = this.defaults;
    this.revision = `r${++fixture.revisionSeq}`;
    this.status = "ready";
    this.error = null;
    this.changed();
  }
  save = async (values: any, revision: string): Promise<boolean> => {
    if (revision !== this.revision) {
      this.saveError = null;
      this.changed();
      return false;
    }
    this.saving = true;
    this.saveError = null;
    this.changed();
    try {
      const parsed = this.def.schema.parse(values);
      this.values = parsed;
      this.revision = `r${++fixture.revisionSeq}`;
      this.status = "ready";
      return true;
    } catch (error) {
      this.saveError = error instanceof Error ? error.message : String(error);
      return false;
    } finally {
      this.saving = false;
      this.changed();
    }
  };
  reset = async (): Promise<boolean> => {
    this.values = this.defaults;
    this.revision = `r${++fixture.revisionSeq}`;
    this.status = "ready";
    this.saveError = null;
    this.changed();
    return true;
  };
  reload = async (): Promise<void> => { this.load(); };
}

export function useSettings(definition: any) {
  let store = fixture.settingsStores.get(definition.id);
  if (!store) {
    store = new SettingsStore(definition);
    fixture.settingsStores.set(definition.id, store);
    setTimeout(() => store!.load(), 0);
  }
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

// ---------------------------------------------------------------------------
// react-native primitives → real DOM with RN base styles
// ---------------------------------------------------------------------------

const PX_PROPS = new Set([
  "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight",
  "padding", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight",
  "paddingHorizontal", "paddingVertical", "margin", "marginTop", "marginBottom",
  "marginLeft", "marginRight", "marginHorizontal", "marginVertical",
  "gap", "rowGap", "columnGap", "borderRadius", "borderWidth",
  "borderTopWidth", "borderBottomWidth", "borderLeftWidth", "borderRightWidth",
  "fontSize", "lineHeight", "top", "bottom", "left", "right",
]);

export function rnStyle(style: any): any {
  if (!style) return {};
  const flat = Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean).map(rnStyle)) : style;
  const css: any = {};
  for (const [key, value] of Object.entries(flat)) {
    if (value == null) continue;
    if (key === "flex") { css.flexGrow = value; css.flexShrink = 1; css.flexBasis = "0%"; continue; }
    if (key === "paddingHorizontal") { css.paddingLeft = px(value); css.paddingRight = px(value); continue; }
    if (key === "paddingVertical") { css.paddingTop = px(value); css.paddingBottom = px(value); continue; }
    if (key === "marginHorizontal") { css.marginLeft = px(value); css.marginRight = px(value); continue; }
    if (key === "marginVertical") { css.marginTop = px(value); css.marginBottom = px(value); continue; }
    if (key === "textAlignVertical") { css.verticalAlign = value; continue; }
    if (key === "fontWeight") { css.fontWeight = value; continue; }
    if (PX_PROPS.has(key)) { css[key] = px(value); continue; }
    css[key] = value;
  }
  return css;
}
function px(value: unknown): any { return typeof value === "number" ? `${value}px` : value; }

// VIEW_BASE mirrors react-native-web's view$raw stylesheet. minHeight/minWidth:0 are
// part of the real host contract (verified read-only against the Paseo 0.22.2 web bundle,
// dispatch 137-A O8): without them flex children cannot shrink below content size and
// narrow-viewport geometry assertions would report artificial overflow.
const VIEW_BASE: any = { boxSizing: "border-box", display: "flex", flexDirection: "column", alignItems: "stretch", flexShrink: 0, minHeight: 0, minWidth: 0, position: "relative" };

export const View = forwardRef(function View({ children, style, testID, accessibilityLabel, accessibilityRole, ...rest }: any, ref: any) {
  return <div ref={ref} data-testid={testID} aria-label={accessibilityLabel} role={accessibilityRole} style={{ ...VIEW_BASE, ...rnStyle(style) }}>{children}</div>;
});

export function Text({ children, style, numberOfLines, accessibilityRole, accessibilityLabel, selectable, testID }: any) {
  const clamp = numberOfLines != null ? {
    display: "-webkit-box", WebkitLineClamp: numberOfLines, WebkitBoxOrient: "vertical", overflow: "hidden",
  } : {};
  return <span data-testid={testID} role={accessibilityRole} aria-label={accessibilityLabel} style={{ ...rnStyle(style), ...clamp }}>{children}</span>;
}

export function Pressable({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID }: any) {
  const role = accessibilityRole ?? "button";
  const checked = accessibilityState?.checked;
  return (
    <div
      data-testid={testID}
      role={role}
      aria-label={accessibilityLabel}
      aria-disabled={disabled ? true : undefined}
      aria-checked={checked !== undefined ? checked : undefined}
      onClick={disabled ? undefined : (event) => { event.stopPropagation(); onPress?.(event); }}
      style={{ ...VIEW_BASE, cursor: disabled ? "default" : "pointer", ...rnStyle(style) }}
    >
      {children}
    </div>
  );
}

export function Switch({ value, onValueChange, disabled, accessibilityLabel, testID, style }: any) {
  return (
    <button
      type="button"
      data-testid={testID}
      role="switch"
      aria-checked={Boolean(value)}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={() => onValueChange?.(!value)}
      style={{ width: 42, height: 24, borderRadius: 12, border: "1px solid #999", backgroundColor: value ? "#20744a" : "#ccc", flexShrink: 0, cursor: disabled ? "default" : "pointer", ...rnStyle(style) }}
    />
  );
}

export const TextInput = forwardRef(function TextInput(
  { value, defaultValue, onChangeText, placeholder, placeholderTextColor, editable, secureTextEntry, multiline, numberOfLines, style, testID, accessibilityLabel, onBlur, onFocus }: any,
  ref: any,
) {
  const innerRef = useRef<any>(null);
  useImperativeHandle(ref, () => ({
    focus: () => innerRef.current?.focus(),
    blur: () => innerRef.current?.blur(),
    clear: () => { if (innerRef.current) innerRef.current.value = ""; },
    isFocused: () => document.activeElement === innerRef.current,
  }), []);
  const common: any = {
    ref: innerRef,
    "data-testid": testID,
    "aria-label": accessibilityLabel,
    placeholder,
    disabled: editable === false,
    onBlur,
    onFocus,
    style: { boxSizing: "border-box", font: "inherit", color: "inherit", ...rnStyle(style) },
    ...(value !== undefined ? { value } : { defaultValue: defaultValue ?? "" }),
    onChange: (event: any) => onChangeText?.(event.target.value),
  };
  if (multiline) return <textarea {...common} rows={numberOfLines ?? 3} />;
  return <input {...common} type={secureTextEntry ? "password" : "text"} />;
});

export function ScrollView({ children, style, contentContainerStyle, testID }: any) {
  return (
    <div data-testid={testID} data-scrollview style={{ boxSizing: "border-box", display: "flex", flexDirection: "column", flexGrow: 1, flexShrink: 1, minHeight: 0, overflowY: "auto", ...rnStyle(style) }}>
      <div style={{ display: "flex", flexDirection: "column", ...rnStyle(contentContainerStyle) }}>{children}</div>
    </div>
  );
}

export const Platform = { OS: "web", select: (options: any) => options.web ?? options.default };

// ---------------------------------------------------------------------------
// SDK UI doubles (real DOM, host slot semantics)
// ---------------------------------------------------------------------------

const BORDER = "1px solid #d7d7d7";

export function Icon({ name, size, color }: any) {
  return <span data-icon={name} aria-hidden style={{ display: "inline-block", width: size ?? 16, height: size ?? 16, backgroundColor: color ?? "#888", borderRadius: 3, flexShrink: 0 }} />;
}

export function SettingsSection({ title, info, children, testID }: { title: string; info?: ReactNode; trailing?: ReactNode; children?: ReactNode; testID?: string }) {
  return (
    <section data-testid={testID} data-settings-section style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div data-section-header style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontWeight: 600, fontSize: 15 }}>{title}</span>
        {info != null ? <span data-section-info style={{ color: "#666", fontSize: 12 }}>{info}</span> : null}
      </div>
      {children}
    </section>
  );
}
export const SettingsGroup = SettingsSection;

export function SettingsCard({ children, testID }: { children?: ReactNode; testID?: string }) {
  return (
    <div data-testid={testID} data-settings-card style={{ display: "flex", flexDirection: "column", border: BORDER, borderRadius: 10, backgroundColor: "#fff" }}>
      {Children.toArray(children).map((child, index) => (
        <div key={isValidElement(child) ? child.key : index} data-card-slot style={{ padding: "10px 14px", ...(index ? { borderTop: BORDER } : {}) }}>
          {child}
        </div>
      ))}
    </div>
  );
}

function RowShell({ label, hint, error, children, testID }: { label?: string; hint?: string; error?: string | null; children?: ReactNode; testID?: string }) {
  return (
    <div data-testid={testID} data-settings-row style={{ display: "flex", flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
      <div data-row-label style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        {label ? <span style={{ fontSize: 13, fontWeight: 600 }}>{label}</span> : null}
        {hint ? <span data-row-hint style={{ fontSize: 12, color: "#666" }}>{hint}</span> : null}
        {error ? <span role="alert" data-row-error style={{ fontSize: 12, color: "#c62828" }}>{error}</span> : null}
      </div>
      {children != null ? <div data-row-control style={{ flexShrink: 1, maxWidth: "100%" }}>{children}</div> : null}
    </div>
  );
}

export function SettingsRow(props: any) { return <RowShell {...props} />; }

export const SettingsInput = forwardRef(function SettingsInput(
  { label, hint, error, initialValue, onChangeText, placeholder, disabled, secureTextEntry, testID }: any,
  ref: any,
) {
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({
    focus: () => inputRef.current?.focus(),
    blur: () => inputRef.current?.blur(),
    getText: () => inputRef.current?.value ?? "",
    replaceText: (text: string) => { if (inputRef.current) inputRef.current.value = text; },
  }), []);
  return (
    <RowShell label={label} hint={hint} error={error} testID={testID}>
      <input
        ref={inputRef}
        aria-label={label}
        type={secureTextEntry ? "password" : "text"}
        defaultValue={initialValue ?? ""}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => onChangeText?.(event.currentTarget.value)}
        style={{ boxSizing: "border-box", width: 280, maxWidth: "100%", padding: "6px 10px", fontSize: 13, border: BORDER, borderRadius: 6 }}
      />
    </RowShell>
  );
});

export function SettingsAction({ label, hint, error, actionLabel, onPress, disabled, testID }: any) {
  return (
    <RowShell label={label} hint={hint} error={error} testID={testID}>
      <button type="button" aria-label={actionLabel} disabled={disabled} onClick={() => onPress?.()}
        style={{ padding: "6px 14px", fontSize: 13, border: BORDER, borderRadius: 6, backgroundColor: "#fafafa", cursor: disabled ? "default" : "pointer" }}>
        {actionLabel}
      </button>
    </RowShell>
  );
}

export function SettingsSwitch({ label, hint, error, value, onValueChange, disabled, testID }: any) {
  return (
    <RowShell label={label} hint={hint} error={error} testID={testID}>
      <Switch value={value} onValueChange={onValueChange} disabled={disabled} accessibilityLabel={label} />
    </RowShell>
  );
}

export function SettingsSelect({ label, hint, error, value, options, onValueChange, disabled, testID }: any) {
  return (
    <RowShell label={label} hint={hint} error={error} testID={testID}>
      <select
        aria-label={label}
        data-testid={testID}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange?.(event.currentTarget.value)}
        style={{ padding: "6px 10px", fontSize: 13, border: BORDER, borderRadius: 6, maxWidth: 320 }}
      >
        {(options ?? []).map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </RowShell>
  );
}

export function Loading() {
  return <div role="status" data-loading style={{ flex: 1, minHeight: 120, display: "flex", alignItems: "center", justifyContent: "center", color: "#666" }}>加载中…</div>;
}

// ---------------------------------------------------------------------------
// Host PageLayout shell (0.22.2 contract, see provenance header)
// ---------------------------------------------------------------------------

export function PageLayout({ title, testID, children, width = "default" }: { title?: string; testID?: string; children?: ReactNode; width?: "default" | "wide" }) {
  return (
    <div data-page-layout style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", backgroundColor: "#ffffff" }}>
      <div data-page-header style={{ padding: "12px 16px", borderBottom: "1px solid #e3e3e3", fontWeight: 600 }}>{title}</div>
      <div data-scroll-body data-testid={testID} style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        <div data-page-content style={{ boxSizing: "border-box", padding: 16, paddingTop: 24, width: "100%", maxWidth: width === "wide" ? 1080 : 720, margin: "0 auto" }}>
          {children}
        </div>
      </div>
    </div>
  );
}

export { createElement };