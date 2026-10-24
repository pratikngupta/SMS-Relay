import { escapeHtml } from "./format.js?v=12";
import { $ } from "./dom.js?v=12";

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

// Chrome routes Esc through the form rather than the dialog, and every modal's submit handler
// prevents the default — so the dialog has to be closed by hand.
$("#modal").addEventListener("keydown", (event) => {
  if (event.key === "Escape") $("#modal").close();
});
