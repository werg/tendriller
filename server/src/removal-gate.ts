// The removal gate: an inline script the host injects right after the deferred runtime tag.
// When this page's data was removed from this device (the runtime's removal marker,
// `tendril:local-removed` in runtime/src/device.ts, is set) and this is not a sign-in
// navigation (`?_tendril_signin`), it turns the rest of the document into hidden text, so the
// page's own markup and scripts are never parsed and none of its code runs. The deferred
// runtime then boots, sees the marker and shows the removal page (DOMContentLoaded and load
// still fire). Storage errors leave the page to load normally; the runtime still closes it.
import { REMOVAL_GATE_CODE } from "../../contract/platform-scripts.mjs";

export const REMOVAL_GATE_SCRIPT = `<script>${REMOVAL_GATE_CODE}</script>`;
