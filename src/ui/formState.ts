// Carry drafts across synchronous redraws only. Never put credentials in markup or storage.
export function captureFormState(root: HTMLElement): () => void {
  const drafts = Array.from(root.querySelectorAll<HTMLInputElement>(
    '#set-overlay input[id^="cfg-"], #new-pl-name, #modal-new-pl, #pl-rename-form:not([hidden]) input'
  ));
  const active = document.activeElement;
  const field = active instanceof HTMLInputElement && active.matches('.text-input') ? active : null;
  const start = field?.selectionStart;
  const end = field?.selectionEnd;
  const direction = field?.selectionDirection;

  return () => {
    for (const input of drafts) {
      const next = document.getElementById(input.id) as HTMLInputElement | null;
      if (!next || next.type !== input.type) continue;
      if (input.type === 'checkbox') next.checked = input.checked;
      else next.value = input.value;
      if (next.id === 'pl-rename-input' && next.form) next.form.hidden = false;
    }
    if (!field) return;
    const replacement = field.id ? document.getElementById(field.id)
      : root.querySelector(`#track-editor input[name="${CSS.escape(field.name)}"]`);
    if (!(replacement instanceof HTMLInputElement) || replacement.closest('[inert], [hidden]')) return;
    const top = root.querySelectorAll('.overlay');
    if (top.length && !top[top.length - 1].contains(replacement)) return;
    replacement.focus({ preventScroll: true });
    if (start != null && end != null) replacement.setSelectionRange(start, end, direction ?? undefined);
  };
}
