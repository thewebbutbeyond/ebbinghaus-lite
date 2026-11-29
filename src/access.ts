import { el } from "./review-view.ts";

const copy = {
  en: {
    signIn: "Sign in",
    username: "Username",
    password: "Password",
    checking: "Checking…",
    forgot: "Forgot your password?",
    contact: "Contact us",
    incorrect: "Incorrect username or password.",
    genericError: "Something went wrong.",
    description: "Sign in to Ebbinghaus Lite to find your assigned courses and study progress.",
  },
  fr: {
    signIn: "Se connecter",
    username: "Nom d’utilisateur",
    password: "Mot de passe",
    checking: "Vérification…",
    forgot: "Mot de passe oublié ?",
    contact: "Nous contacter",
    incorrect: "Nom d’utilisateur ou mot de passe incorrect.",
    genericError: "Une erreur est survenue.",
    description: "Connectez-vous à Ebbinghaus Lite pour retrouver vos cours et votre progression.",
  },
};

function isEnglish(): boolean {
  return new URLSearchParams(location.search).get("lang") === "en";
}

export function contactUrl(): string {
  const origin = import.meta.env.VITE_EBBINGHAUS_SITE_ORIGIN || "https://www.ebbinghaus.be";
  return origin + "/contact" + (isEnglish() ? "?lang=en" : "");
}

export function renderAccess(signal: AbortSignal, signedIn: () => void): HTMLElement {
  const english = isEnglish();
  const t = english ? copy.en : copy.fr;
  document.documentElement.lang = english ? "en" : "fr";
  document.title = t.signIn + " · Ebbinghaus Lite";
  document.querySelector('meta[name="description"]')?.setAttribute("content", t.description);

  const page = el("section", "portal-page");
  const form = el("form", "panel portal-login portal-access");
  const notice = el("p", "notice");
  notice.setAttribute("role", "status");

  function field(label: string, name: string, type: string, autocomplete: string, maxLength: number) {
    const input = el("input");
    const wrapper = el("label", "", label);
    input.name = name;
    input.type = type;
    input.setAttribute("autocomplete", autocomplete);
    input.maxLength = maxLength;
    input.required = true;
    wrapper.append(input);
    return { wrapper, input };
  }

  const username = field(t.username, "username", "text", "username", 254);
  username.input.autocapitalize = "none";
  username.input.spellcheck = false;
  const password = field(t.password, "password", "password", "current-password", 1024);
  const submit = el("button", "button button-primary", t.signIn);
  submit.type = "submit";
  const details = el("p", "access-note");
  const contact = el("a", "", t.contact);
  contact.href = contactUrl();
  details.append(t.forgot + " ", contact);
  form.append(el("h1", "", t.signIn), username.wrapper, password.wrapper, notice, submit, details);
  page.append(form);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled || signal.aborted) return;
    const fields = { username: username.input.value, password: password.input.value };
    password.input.value = "";
    submit.disabled = true;
    submit.textContent = t.checking;
    notice.textContent = "";
    try {
      const response = await fetch("/api/session", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(fields),
      });
      if (signal.aborted) return;
      if (response.status === 401) {
        notice.textContent = t.incorrect;
        password.input.focus();
        return;
      }
      if (!response.ok) throw new Error();
      signedIn();
    } catch {
      if (!signal.aborted) notice.textContent = t.genericError;
    } finally {
      submit.disabled = false;
      submit.textContent = t.signIn;
    }
  });
  return page;
}
