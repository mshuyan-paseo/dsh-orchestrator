/**
 * Real-browser fixture for dsh-orchestrator (dispatch 82-B2, G6).
 *
 * Renders the plugin's REAL settings screen (client/settings-screen.tsx, which
 * mounts client/supplier-manager.tsx) with REAL react + react-dom inside the
 * faithful Paseo 0.22.2 PageLayout scroll shell. Supplier CRUD and breaker RPCs
 * bridge over HTTP to the Node driver, which runs the REAL server SupplierStore
 * and StateStore against a temporary directory — redaction, cross-origin rejection,
 * persistence and breaker state are production server code, not a re-implementation. Fetch/test RPCs return
 * delayed fixture results (documented-minimal: the upstream network stack is
 * covered by tests/model-fetcher.test.ts and tests/errors-and-models.test.ts).
 */
import { createRoot } from "react-dom/client";
import { OrchestratorSettingsScreen } from "../../client/settings-screen.tsx";
import { PageLayout, ToastHost, fixture } from "./host-dom.tsx";

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#f5f5f5", surface2: "#eeeeee",
    foreground: "#111111", foregroundMuted: "#666666", border: "#cccccc",
    statusDanger: "#c62828", statusWarning: "#b26a00", statusSuccess: "#2e7d32",
    accent: "#20744a", accentForeground: "#ffffff",
  },
  fontSize: { sm: 13, base: 14, lg: 18 },
};
const layout = { compact: false, platform: "web" };

function App() {
  return (
    <div data-host-app style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <PageLayout title="DSH 智能调度" testID="settings-detail-scroll-body">
        <OrchestratorSettingsScreen theme={theme as any} layout={layout as any} />
      </PageLayout>
      <ToastHost />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
fixture.mounted = true;