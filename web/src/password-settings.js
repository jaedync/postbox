import { normalizePasswordStatus } from "./api.js";

const MIN_LENGTH = 6;

function make(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function passwordField(id, label, autocomplete) {
  const input = make("input", "text-input");
  input.id = id;
  input.type = "password";
  input.autocomplete = autocomplete;
  input.required = true;
  if (autocomplete === "new-password") input.minLength = MIN_LENGTH;
  const field = make("label", "field-stack");
  field.append(make("span", "settings-sub-label", label), input);
  return { field, input };
}

function banner(id, className, role) {
  const node = make("div", `banner ${className}`);
  node.id = id;
  node.setAttribute("role", role);
  node.hidden = true;
  return node;
}

/**
 * The Password card of Settings. `sync(state)` shows the controls that the password status permits,
 * and it keeps the focus and the text of the fields. `onRefused` runs when the server refuses a change:
 * another browser can have changed the status.
 */
export function createPasswordSettings({ api, onChanged, onRefused }) {
  const section = make("section", "settings-card");
  const status = make("p", "password-status");
  status.id = "settings-pw-status";
  const error = banner("settings-pw-error", "banner-error", "alert");
  const done = banner("settings-pw-ok", "banner-ok", "status");

  const form = make("form", "password-change-form");
  const current = passwordField("pw-current-input", "Current password", "current-password");
  const next = passwordField("pw-new-input", "New password", "new-password");
  const confirm = passwordField("pw-confirm-input", "Confirm new password", "new-password");
  const save = make("button", "btn btn-primary");
  save.type = "submit";
  const remove = make("button", "btn btn-danger", "Remove password");
  remove.id = "pw-remove-btn";
  remove.type = "button";
  const consequence = make("p", "password-status", "If you remove the password, anyone on the LAN can open the workspace.");
  consequence.id = "pw-remove-effect";
  remove.setAttribute("aria-describedby", consequence.id);
  const actions = make("div", "password-change-actions");
  actions.append(save, remove);
  form.append(current.field, next.field, confirm.field, actions, consequence);
  section.append(make("h3", "section-heading", "Password"), status, error, done, form);

  let configured = true;

  const showError = (text) => {
    done.hidden = true;
    error.textContent = text;
    error.hidden = false;
  };

  const run = async (request, doneText) => {
    error.hidden = true;
    done.hidden = true;
    save.disabled = true;
    remove.disabled = true;
    try {
      const changed = await request();
      form.reset();
      done.textContent = doneText;
      done.hidden = false;
      onChanged(changed);
    } catch (err) {
      showError(err?.message || "Failed to update password.");
      onRefused();
    } finally {
      save.disabled = false;
      remove.disabled = false;
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const password = next.input.value;
    if (password.length < MIN_LENGTH) {
      showError(`New password must be at least ${MIN_LENGTH} characters.`);
      return;
    }
    if (password !== confirm.input.value) {
      showError("New passwords do not match.");
      return;
    }
    const currentPassword = configured ? current.input.value : "";
    void run(async () => {
      await api.changePassword(currentPassword, password);
      return normalizePasswordStatus({ password_source: "stored", can_remove_password: !remove.hidden });
    }, configured ? "Password updated." : "Password set.");
  });

  remove.addEventListener("click", () => {
    if (!current.input.reportValidity()) return;
    void run(async () => {
      const answer = await api.removePassword(current.input.value);
      return normalizePasswordStatus({ ...answer, password_source: "none" });
    }, "Password removed.");
  });

  return {
    section,
    /** Clears what the last visit to Settings left in the card. */
    reset() {
      form.reset();
      error.hidden = true;
      done.hidden = true;
    },
    sync({ passwordSource, passwordConfigured, passwordlessLan, canRemovePassword }) {
      configured = passwordConfigured;
      form.hidden = passwordSource === "unknown";
      status.hidden = passwordConfigured;
      status.textContent = passwordlessLan ? "No password set (open on LAN)" : "No password set";
      current.field.hidden = !passwordConfigured;
      current.input.disabled = !passwordConfigured;
      save.textContent = passwordConfigured ? "Update password" : "Set password";
      remove.hidden = !canRemovePassword;
      consequence.hidden = !canRemovePassword;
    },
  };
}
