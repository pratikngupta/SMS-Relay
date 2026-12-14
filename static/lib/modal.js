import { escapeHtml } from "./format.js?v=15";
import { $, icon } from "./dom.js?v=15";

export function confirmDialog(title, text, confirmLabel = "Delete") {
  return new Promise((resolve) => {
    const modal = $("#modal");
    modal.innerHTML = `
      <form method="dialog">
        <div class="modal-head"><h2>${escapeHtml(title)}</h2></div>
        <div class="modal-body"><p class="muted">${escapeHtml(text)}</p></div>
        <div class="modal-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" value="ok">${escapeHtml(confirmLabel)}</button></div>
      </form>`;
    modal.addEventListener("close", () => resolve(modal.returnValue === "ok"), { once: true });
    modal.showModal();
  });
}

// A read-only key reference, opened by "?" itself. Esc closes it through the listener below.
export function shortcutSheet(rows) {
  const modal = $("#modal");
  modal.innerHTML = `
    <form method="dialog">
      <div class="modal-head"><h2>Keyboard shortcuts</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <dl class="shortcut-list">${rows.map((row) => `<dt><kbd>${escapeHtml(row.key)}</kbd></dt><dd>${escapeHtml(row.what)}</dd>`).join("")}</dl>
      </div>
    </form>`;
  modal.showModal();
}

// Chrome routes Esc through the form rather than the dialog, and every modal's submit handler
// prevents the default — so the dialog has to be closed by hand.
$("#modal").addEventListener("keydown", (event) => {
  if (event.key === "Escape") $("#modal").close();
});
