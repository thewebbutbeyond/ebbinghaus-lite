/// <reference types="vite/client" />
import { coursePage, courseRow } from "./course-page.ts";
import { icon } from "./icons.ts";
import { validateDeck, type Card } from "./import.ts";
import { action, countLabel, el, renderCard, renderReview, revealedCard } from "./review-view.ts";
import type { DeckActivity, StudentActivity, ProgressReport, ProgressSummary, ReviewAction, ReviewProgress } from "./progression.ts";
import { contactUrl, renderAccess } from "./access.ts";
import { catalog } from "./lite-catalog.ts";
import { simulationViews } from "./simulation-views.ts";
import waitSvg from "./portal-wait.svg?raw";

type Named = Readonly<{ id: string; title: string }>;
type Paper = Named & { subject?: { id: string }; correction?: { id: string } };
type Course = Named & { decks: Named[]; sheets: Named[]; papers: Paper[] };
type Profile = { displayName: string; accountLabel: string; teacher: boolean; students: { id: string; name: string }[] };
type TrackedDeck = { name: string; cards: readonly Card[]; progress: ReviewProgress; url: string };
type Route = { kind: "courses" } | { kind: "students" } | { kind: "dashboard" } | { kind: "progress"; studentId?: string; courseId?: string; deckId?: string } | { kind: "course"; courseId: string } |
  { kind: "deck"; courseId: string; deckId: string } |
  { kind: "simulation"; courseId: string; simulationId: string } | { kind: "missing" };

const main = document.querySelector<HTMLElement>("#portal-main")!;
const waitStatus = document.querySelector<HTMLElement>("#portal-status")!;
const view = document.querySelector<HTMLElement>("#portal-view")!;
const notice = document.querySelector<HTMLElement>("#portal-notice")!;
const back = document.querySelector<HTMLAnchorElement>("#portal-back")!;
const brand = document.querySelector<HTMLAnchorElement>(".portal-header .brand")!;
const logout = document.querySelector<HTMLButtonElement>("#portal-logout")!;
const account = document.querySelector<HTMLDetailsElement>("#portal-account")!;
const accountName = document.querySelector<HTMLElement>("#portal-account-name")!;
const sidebar = document.querySelector<HTMLElement>("#student-sidebar")!;
const sidebarToggle = document.querySelector<HTMLButtonElement>("#sidebar-toggle")!;
const navLinks = [...sidebar.querySelectorAll<HTMLAnchorElement>("nav a")];
const narrow = matchMedia("(max-width: 700px)");
function setCompact(compact: boolean) {
  sidebar.classList.toggle("compact", compact);
  sidebarToggle.setAttribute("aria-expanded", String(!compact));
  sidebarToggle.title = compact ? "Déployer le menu" : "Replier le menu";
  sidebarToggle.setAttribute("aria-label", sidebarToggle.title);
}
sidebarToggle.append(icon("panel"));
navLinks[0]!.prepend(icon("home"));
navLinks[1]!.prepend(icon("book"));
navLinks[2]!.prepend(icon("chart"));
setCompact(narrow.matches);
narrow.addEventListener("change", () => setCompact(narrow.matches));
sidebarToggle.addEventListener("click", () => setCompact(sidebarToggle.getAttribute("aria-expanded") === "true"));
sidebar.addEventListener("click", event => {
  if (narrow.matches && event.target instanceof Element && event.target.closest("a")) setCompact(true);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && narrow.matches && !sidebar.hidden && !sidebar.classList.contains("compact")) {
    setCompact(true);
    sidebarToggle.focus();
  }
});
const catalogCourses = catalog.flatMap(institution => institution.departments.flatMap(department => department.courses));
const sessionDate = new Intl.DateTimeFormat("fr-BE", { dateStyle: "medium" });
const sessionTime = new Intl.DateTimeFormat("fr-BE", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const tabs = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("ebbinghaus-portal-auth");
let navigation = new AbortController();
let deck: TrackedDeck | null = null;
let saving = false;
let authenticated = false;
let signingOut = false;

function currentRoute(): Route {
  const path = location.hash.slice(1).split("?")[0];
  if (!path || path === "/") return { kind: "dashboard" };
  if (path === "/cours") return { kind: "courses" };
  if (path === "/eleves") return { kind: "students" };
  const progress = /^\/progression(?:\/([A-Za-z0-9_-]+))?(?:\/cours\/([A-Za-z0-9_-]+)(?:\/a-revoir\/([A-Za-z0-9_-]+))?)?$/.exec(path);
  if (progress) return { kind: "progress", studentId: progress[1], courseId: progress[2], deckId: progress[3] };
  const match = /^\/cours\/([A-Za-z0-9_-]+)(?:\/(paquet|simulations)\/([A-Za-z0-9_-]+))?$/.exec(path);
  if (!match?.[1]) return { kind: "missing" };
  const [, courseId, collection, resourceId] = match;
  if (collection === "paquet" && resourceId) return { kind: "deck", courseId, deckId: resourceId };
  if (collection === "simulations" && resourceId) return { kind: "simulation", courseId, simulationId: resourceId };
  return { kind: "course", courseId: match[1] };
}

function courseLink(id: string): string {
  return "#/cours/" + encodeURIComponent(id);
}

function courseApi(id: string): string {
  return "/api/courses/" + encodeURIComponent(id);
}

function link(label: string, href: string, classes = "button button-outline"): HTMLAnchorElement {
  const element = el("a", classes, label);
  element.href = href;
  return element;
}

function message(text = ""): void {
  notice.textContent = text;
  notice.dataset.tone = text ? "error" : "";
}

function screen(title: string, centered = false): HTMLElement {
  const element = el("section", "portal-page");
  element.append(el("h1", centered ? "portal-centered-heading" : "", title));
  return element;
}

function showBack(label: string, href: string): void {
  back.querySelector("span")!.textContent = label;
  back.href = href;
  back.hidden = false;
}

function replace(element: HTMLElement, focus = false): void {
  waitStatus.textContent = "";
  view.replaceChildren(element);
  if (focus) main.focus();
}

function showWait(label: string): void {
  const page = el("div", "portal-page portal-wait");
  page.setAttribute("aria-hidden", "true");
  page.innerHTML = waitSvg;
  replace(page);
  waitStatus.textContent = label;
}

function setAuthenticated(value: boolean): void {
  authenticated = value;
  account.hidden = !value;
  if (!value) {
    accountName.textContent = "";
    sidebar.hidden = true;
  }
  brand.href = value ? "/portal/" : loginUrl();
}

function loginUrl(): string {
  const english = new URLSearchParams(location.search).get("lang") === "en";
  return "/access" + (english ? "?lang=en" : "") + "#login";
}

function clearView(): void {
  navigation.abort();
  navigation = new AbortController();
  deck = null;
  saving = false;
  account.open = false;
  back.hidden = true;
  document.title = "Ebbinghaus Lite";
  document.documentElement.lang = "fr";
  document.querySelector('meta[name="description"]')?.setAttribute("content",
    "Retrouvez vos cours et votre progression sur Ebbinghaus Lite.");
  waitStatus.textContent = "";
  view.replaceChildren();
  message();
}

function goToLogin(returnHash = ""): void {
  clearView();
  setAuthenticated(false);
  history.replaceState({ returnHash }, "", loginUrl());
  showAccess(true);
}

function dashboardUrl(): string {
  const returnHash: unknown = history.state?.returnHash;
  return "/portal/" + (typeof returnHash === "string" && /^#\/(cours(?:\/|$)|eleves$|progression(?:\/|$))/.test(returnHash) ? returnHash : "");
}

function showAccess(focus: boolean): void {
  setAuthenticated(false);
  replace(renderAccess(navigation.signal, () => {
    tabs?.postMessage("signed-in");
    location.replace(dashboardUrl());
  }), focus);
}

function request(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, cache: "no-store", credentials: "same-origin" });
}

function showDashboard(courses: Named[], focus: boolean): void {
  const page = screen("Mes cours", true);
  if (courses.length === 0) page.append(el("p", "", "Aucun cours ne t’a encore été attribué."));
  else {
    const list = el("ul", "portal-list");
    for (const course of courses) {
      list.append(courseRow(course.title, courseLink(course.id)));
    }
    page.append(list);
  }
  replace(page, focus);
}

function homePage(name: string, question: string): HTMLElement {
  const page = el("section", "portal-page student-home");
  const heading = el("h1", "student-greeting");
  const wave = el("span", "student-wave", "👋");
  wave.setAttribute("aria-hidden", "true");
  heading.append("Salut " + name + " ", wave, el("br"), question);
  page.append(heading);
  return page;
}

function showTeacherHome(profile: Profile, recent: StudentActivity[], focus: boolean): void {
  const page = homePage(profile.displayName, "Où en sont tes élèves ?");
  const section = el("section", "student-home-section");
  section.append(el("h2", "", "Activité récente des élèves"));
  if (recent.length) {
    const list = el("ul", "panel student-recent");
    for (const deck of recent) {
      const row = link("", reportLink(deck.studentId, deck.courseId) + "?paquet=" + encodeURIComponent(deck.deckId), "student-recent-row");
      const info = el("span");
      const score = countLabel(deck.mastered) + (deck.mastered === 1 ? " maîtrisée" : " maîtrisées") + " sur " + deck.total;
      info.append(el("strong", "", deck.studentName), el("small", "student-caption", deck.courseTitle + " · " + deck.title),
        el("small", "student-caption", score));
      row.append(info, icon("chevronRight"));
      const item = el("li");
      item.append(row);
      list.append(item);
    }
    section.append(list);
  } else {
    const empty = el("div", "panel student-empty");
    empty.append(el("p", "", profile.students.length ? "Tes élèves n’ont pas encore commencé de révision." : "Aucun élève rattaché pour le moment."));
    section.append(empty);
  }
  if (profile.students.length) {
    const more = link("Voir tous mes élèves", "#/eleves", "button button-text student-more");
    more.append(icon("arrowRight"));
    section.append(more);
  }
  page.append(section);
  replace(page, focus);
}

function showStudentHome(name: string, activity: DeckActivity[], hasCourses: boolean, focus: boolean): void {
  const page = homePage(name, "On révise quoi aujourd’hui ?");
  const feature = activity.find(deck => deck.remaining > 0) ?? activity.find(deck => deck.toReview > 0);
  if (feature) {
    const active = feature.remaining > 0;
    const section = el("section", "student-home-section");
    const box = el("div", "panel student-resume");
    const info = el("div");
    const count = active ? feature.remaining : feature.toReview;
    const detail = countLabel(count) + (active ? (count === 1 ? " restante" : " restantes") : " à revoir");
    info.append(el("p", "student-caption", feature.courseTitle), el("h3", "", feature.title), el("p", "", detail));
    const resume = link(active ? "Reprendre" : "Réviser", courseLink(feature.courseId) + "/paquet/" + encodeURIComponent(feature.deckId), "button button-primary");
    resume.append(icon("arrowRight"));
    box.append(info, resume);
    section.append(el("h2", "", active ? "Séance en cours" : "Cartes à revoir"), box);
    page.append(section);
  } else if (!activity.length) {
    const box = el("section", "panel student-empty");
    box.append(el("p", "", hasCourses ? "Choisis un cours pour commencer ta première séance." : "Aucun cours ne t’a encore été attribué."));
    if (hasCourses) box.append(link("Choisir un cours", "#/cours", "button button-primary"));
    page.append(box);
  }

  if (activity.length) {
    const section = el("section", "student-home-section");
    const list = el("ul", "panel student-recent");
    for (const deck of activity.slice(0, 3)) {
      const item = el("li");
      const row = link("", reportLink(undefined, deck.courseId) + "?paquet=" + encodeURIComponent(deck.deckId), "student-recent-row");
      const info = el("span");
      const score = countLabel(deck.mastered) + (deck.mastered !== 1 ? " maîtrisées" : " maîtrisée") + " sur " + deck.total;
      info.append(el("strong", "", deck.title), el("small", "student-caption", deck.courseTitle + " · " + score));
      row.append(info, icon("chevronRight"));
      item.append(row);
      list.append(item);
    }
    const more = link("Voir toute ma progression", "#/progression", "button button-text student-more");
    more.append(icon("arrowRight"));
    section.append(el("h2", "", "Progression récente"), list, more);
    page.append(section);
  }
  replace(page, focus);
}

function section(label: string): { block: HTMLElement; list: HTMLUListElement } {
  const block = el("section", "portal-section");
  const list = el("ul", "portal-list");
  block.append(el("h2", "", label), list);
  return { block, list };
}

function documentRow(courseId: string, id: string, label: string): HTMLElement {
  const url = courseApi(courseId) + "/documents/" + encodeURIComponent(id);
  const row = el("div", "portal-resource-row");
  const actions = el("div", "portal-document-actions");
  const open = link("Ouvrir", url, "button button-small button-outline");
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  open.setAttribute("aria-label", "Ouvrir — " + label);
  open.setAttribute("aria-description", "S’ouvre dans un nouvel onglet.");
  open.append(icon("arrowUpRight"));
  const download = link("Télécharger", url + "?download=1", "button button-small button-outline portal-download");
  download.setAttribute("aria-label", "Télécharger — " + label);
  download.title = "Télécharger";
  download.append(icon("download"));
  actions.append(open, download);
  row.append(el("span", "portal-resource-name", label), actions);
  return row;
}

function showCourse(course: Course, focus: boolean): void {
  showBack("Mes cours", "#/cours");
  const reference = catalogCourses.find(entry => entry.id === course.id);
  const documentHref = (id: string) => courseApi(course.id) + "/documents/" + encodeURIComponent(id);
  const page = reference ? coursePage({
    ...reference,
    decks: reference.decks.filter(entry => course.decks.some(deck => deck.id === entry.id)),
    sheets: reference.sheets.filter(entry => course.sheets.some(sheet => sheet.id === entry.id)),
    corrections: reference.corrections.filter(entry => course.papers.some(paper => paper.correction?.id === entry.id)),
  }, {
    simulation: id => courseLink(course.id) + "/simulations/" + id,
    deck: id => courseLink(course.id) + "/paquet/" + id,
    document: entry => documentHref(entry.id),
    download: entry => documentHref(entry.id) + "?download=1",
  }) : screen(course.title);
  if (reference) document.title = reference.title + " · ebbinghaus lite";
  // Private resources outside the Lite catalog keep their existing links.
  const extraDecks = course.decks.filter(deck => !reference?.decks.some(entry => entry.id === deck.id));
  const extraSheets = course.sheets.filter(sheet => !reference?.sheets.some(entry => entry.id === sheet.id));
  const extraPapers = course.papers.map(paper => ({
    ...paper,
    correction: reference?.corrections.some(entry => entry.id === paper.correction?.id) ? undefined : paper.correction,
  })).filter(paper => paper.subject || paper.correction);
  if (extraDecks.length) {
    const { block, list } = section("Flashcards");
    for (const entry of extraDecks) {
      list.append(courseRow(entry.title, courseLink(course.id) + "/paquet/" + encodeURIComponent(entry.id)));
    }
    page.append(block);
  }
  if (extraSheets.length) {
    const { block, list } = section("Fiches méthode");
    for (const entry of extraSheets) {
      const item = el("li", "panel portal-item");
      item.append(documentRow(course.id, entry.id, entry.title));
      list.append(item);
    }
    page.append(block);
  }
  if (extraPapers.length) {
    const { block, list } = section("Sujets et corrigés");
    for (const paper of extraPapers) {
      const item = el("li", "panel portal-item");
      item.append(el("h3", "", paper.title));
      if (paper.subject) item.append(documentRow(course.id, paper.subject.id, "Sujet"));
      if (paper.correction) item.append(documentRow(course.id, paper.correction.id, "Corrigé"));
      list.append(item);
    }
    page.append(block);
  }
  if (!reference?.simulations?.length && !course.decks.length && !course.sheets.length && !course.papers.length) {
    page.append(el("p", "", "Aucune ressource publiée pour ce cours."));
  }
  replace(page, focus);
}

function progressLine(label: string, decoration: string): HTMLParagraphElement {
  const line = el("p", "", label);
  const emoji = el("span", "", decoration + " ");
  emoji.setAttribute("aria-hidden", "true");
  line.prepend(emoji);
  return line;
}

function progressScore(summary: ProgressSummary): HTMLParagraphElement {
  const { mastered, total } = summary;
  const percentage = Math.floor(mastered * 100 / total);
  const score = `${mastered} carte${mastered > 1 ? "s maîtrisées" : " maîtrisée"} sur ${total}`;
  return progressLine(`${score} • ${percentage} %`, "💪");
}

function progressDetails(summary: ProgressSummary, reviewLink?: HTMLAnchorElement): HTMLElement[] {
  const details: HTMLElement[] = [];
  const { firstMastery, revisions, lastSession, sessions } = summary;
  if (reviewLink && summary.difficulties.length) {
    const row = el("div", "portal-difficulty-row");
    reviewLink.append(icon("search"));
    row.append(progressLine(countLabel(summary.difficulties.length) + " à revoir", "📖"), reviewLink);
    details.push(row);
  }
  if (firstMastery !== null) {
    details.push(progressLine(`Paquet maîtrisé en ${firstMastery} séance${firstMastery === 1 ? "" : "s"} !`, "🎉"));
    const revisionCount = revisions === 0 ? "aucune" : `${revisions} séance${revisions === 1 ? "" : "s"}`;
    details.push(progressLine(`Révisions depuis la maîtrise : ${revisionCount}`, "📖"));
  } else {
    const completed = sessions === 0 ? "Aucune séance terminée"
      : sessions === 1 ? "1 séance terminée" : `${sessions} séances terminées`;
    details.push(progressLine(completed, "📘"));
  }
  if (lastSession) {
    const { known, total, completedAt } = lastSession;
    const result = progressLine(`Dernière séance : ${known} sur ${total}`, "📅");
    if (completedAt !== undefined) {
      const time = el("time", "", `${sessionDate.format(completedAt)} à ${sessionTime.format(completedAt).replace(":", " h ")}`);
      time.dateTime = new Date(completedAt).toISOString();
      result.append(" · ", time);
    }
    details.push(result);
  }
  if (!reviewLink && summary.difficulties.length) {
    const questions = el("ul");
    for (const question of summary.difficulties) questions.append(el("li", "", question));
    details.push(el("p", "", "À revoir"), questions);
  }
  return details;
}

function updateAccount(profile: Profile, route: Route): void {
  accountName.textContent = profile.accountLabel;
  const teacherMenu = profile.teacher || profile.students.length > 0;
  const last = navLinks[2]!;
  const label = teacherMenu ? "Mes élèves" : "Ma progression";
  if (last.title !== label) {
    last.title = label;
    last.setAttribute("aria-label", label);
    last.href = teacherMenu ? "#/eleves" : "#/progression";
    last.replaceChildren(icon(teacherMenu ? "students" : "chart"), el("span", "", label));
  }
  sidebar.hidden = false;
  const active = route.kind === "dashboard" ? "#/" : route.kind === "students" ? "#/eleves"
    : route.kind === "progress" ? (teacherMenu && route.studentId ? "#/eleves" : "#/progression")
    : ["courses", "course", "deck", "simulation"].includes(route.kind) ? "#/cours" : "";
  for (const a of navLinks) {
    if (a.hash === active) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function showStudents(profile: Profile, focus: boolean): void {
  const page = screen("Mes élèves", true);
  const list = el("ul", "portal-list");
  if (!profile.students.length) page.append(el("p", "", "Aucun élève rattaché."));
  for (const student of profile.students) {
    list.append(courseRow(student.name, "#/progression/" + encodeURIComponent(student.id)));
  }
  page.append(list);
  replace(page, focus);
}

function progressHome(studentId?: string): string {
  return "#/progression" + (studentId ? "/" + encodeURIComponent(studentId) : "");
}

function showProgressCourses(report: { name: string; courses: Named[] }, studentId: string | undefined, focus: boolean): void {
  if (studentId) showBack("Mes élèves", "#/eleves");
  const page = screen(studentId ? "Progression de " + report.name : "Ma progression", !studentId);
  const list = el("ul", "portal-list");
  for (const course of report.courses) {
    list.append(courseRow(course.title, reportLink(studentId, course.id)));
  }
  if (report.courses.length) page.append(list);
  else page.append(el("p", "", "Aucun cours attribué."));
  replace(page, focus);
}

function reportLink(studentId: string | undefined, courseId: string): string {
  return progressHome(studentId) + "/cours/" + encodeURIComponent(courseId);
}

function showCardsToReview(entry: { title: string; cards: Card[] }, focus: boolean): void {
  const page = screen(entry.title);
  const cards = entry.cards;
  if (!cards.length) {
    page.append(el("p", "", "Aucune carte à revoir."));
  } else {
    const cardSlot = el("div");
    cardSlot.append(revealedCard(cards[0]!));
    page.append(cardSlot);
    if (cards.length > 1) {
      let index = 0;
      const nav = el("nav", "portal-reader-nav");
      nav.setAttribute("aria-label", "Cartes à revoir");
      const position = el("span", "", `1 sur ${cards.length}`);
      position.setAttribute("role", "status");
      const previous = el("button", "button button-outline");
      previous.append(icon("arrowLeft"));
      previous.setAttribute("aria-label", "Carte précédente");
      previous.disabled = true;
      const next = el("button", "button button-outline");
      next.append(icon("arrowRight"));
      next.setAttribute("aria-label", "Carte suivante");
      function goTo(i: number): void {
        index = i;
        cardSlot.replaceChildren(revealedCard(cards[index]!));
        position.textContent = `${index + 1} sur ${cards.length}`;
        previous.disabled = index === 0;
        next.disabled = index === cards.length - 1;
        if (previous.disabled) next.focus();
        if (next.disabled) previous.focus();
      }
      previous.addEventListener("click", () => goTo(index - 1));
      next.addEventListener("click", () => goTo(index + 1));
      nav.append(previous, position, next);
      page.append(nav);
    }
  }
  replace(page, focus);
}

function progressFilter(content: HTMLElement, chapters: HTMLElement, notions: HTMLElement): HTMLElement {
  const filter = el("div", "portal-progress-filter");
  const toggle = el("button", "button button-outline portal-progress-toggle", "Filtrer");
  toggle.type = "button";
  const label = "Filtrer la progression";
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", "portal-progress-choices");
  toggle.append(icon("filter"));

  const choices = el("div", "panel portal-progress-choices");
  choices.id = "portal-progress-choices";
  choices.hidden = true;
  const setExpanded = (expanded: boolean) => {
    choices.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
  };

  for (const [label, panel] of [["Par chapitre", chapters], ["Par notion", notions]] as const) {
    const option = el("button", "button button-text", label);
    option.type = "button";
    option.setAttribute("aria-pressed", String(panel === chapters));
    option.append(icon("check"));
    option.addEventListener("click", () => {
      for (const choice of choices.children) choice.setAttribute("aria-pressed", String(choice === option));
      if (content.firstElementChild !== panel) content.replaceChildren(panel);
      setExpanded(false);
      toggle.focus();
    });
    choices.append(option);
  }

  toggle.addEventListener("click", () => setExpanded(choices.hidden));
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || choices.hidden) return;
    event.preventDefault();
    setExpanded(false);
    toggle.focus();
  }, { signal: navigation.signal });
  filter.addEventListener("focusout", event => {
    if (event.relatedTarget instanceof Node && !filter.contains(event.relatedTarget)) setExpanded(false);
  });
  document.addEventListener("click", event => {
    if (!choices.hidden && event.target instanceof Node && !filter.contains(event.target)) setExpanded(false);
  }, { signal: navigation.signal });
  filter.append(toggle, choices);
  return filter;
}

function showProgress(report: ProgressReport, studentId: string | undefined, focus: boolean): void {
  const course = report.courses[0];
  if (!course) return showUnavailable(focus);
  const label = studentId ? "Progression de " + report.name : "Ma progression";
  showBack(label, progressHome(studentId));
  const page = screen(course.title);
  const block = el("div", "portal-section");
  const overview = el("ul", "portal-list");
  const chapters = el("ul", "portal-list");
  const reference = catalogCourses.find(entry => entry.id === course.id);
  const overviewTitles = new Set(reference?.decks.filter(entry => entry.scope === "course").map(entry => entry.title));
  for (const deck of course.decks) {
    const item = el("li", "panel portal-item");
    item.id = "progress-deck-" + deck.id;
    item.append(el("h2", "", deck.title));
    if (deck.summary) {
      const href = reportLink(studentId, course.id) + "/a-revoir/" + encodeURIComponent(deck.id);
      const consult = link("Consulter", href);
      consult.setAttribute("aria-label", "Consulter les cartes à revoir — " + deck.title);
      item.append(progressScore(deck.summary), ...progressDetails(deck.summary, consult));
    } else {
      item.append(el("p", "", "Le contenu du paquet a changé. La progression est conservée en attente de sa restauration."));
    }
    const list = overviewTitles.has(deck.title) ? overview : chapters;
    list.append(item);
  }
  if (overview.childElementCount) block.append(overview);
  if (overview.childElementCount && chapters.childElementCount) block.append(el("hr", "lite-deck-divider"));
  if (chapters.childElementCount) block.append(chapters);
  if (!course.decks.length) block.append(el("p", "", "Aucun paquet de flashcards pour ce cours."));
  if (course.conceptChapters?.length) {
    const notions = el("div", "portal-concept-chapters");
    for (const chapter of course.conceptChapters) {
      const section = el("section", "portal-concept-chapter");
      section.append(el("h2", "lite-subheading", chapter.title));
      if (chapter.concepts.length) {
        const concepts = el("ul", "portal-concept-list");
        for (const concept of chapter.concepts) {
          const item = el("li", "portal-concept");
          const percentage = Math.floor(concept.mastered * 100 / concept.total);
          item.append(el("h3", "", concept.title),
            el("p", "portal-concept-score", `${concept.mastered} sur ${concept.total} · ${percentage} %`));
          if (concept.difficulties.length) {
            const details = el("details");
            const questions = el("ul");
            for (const question of concept.difficulties) questions.append(el("li", "", question));
            details.append(el("summary", "", `À revoir (${concept.difficulties.length})`), questions);
            item.append(details);
          }
          concepts.append(item);
        }
        section.append(concepts);
      } else {
        section.append(el("p", "portal-concept-empty", "Aucune notion classée pour ce chapitre."));
      }
      notions.append(section);
    }
    const content = el("div", "portal-progress-content");
    content.append(block);
    const heading = el("div", "portal-progress-heading");
    heading.append(page.firstElementChild!, progressFilter(content, block, notions));
    page.append(heading, content);
  } else {
    page.append(block);
  }
  replace(page, focus);
  const selected = new URLSearchParams(location.hash.split("?")[1]).get("paquet");
  if (selected) document.getElementById("progress-deck-" + selected)?.scrollIntoView({ block: "center" });
}

function showDeck(focus?: string): void {
  if (!deck) return;
  const { name, cards, progress } = deck;
  if (progress.current !== null) {
    replace(renderCard(name, focus === "answer" ? "answer" : "question", cards[progress.current]!,
      progress.remaining, progress.canUndo, "tracked"));
  } else if (progress.summary.sessions === 0) {
    replace(renderReview({ kind: "ready", name, cards }, "portal"));
  } else {
    const complete = progress.summary.mastered === progress.summary.total;
    const page = el("section", "screen screen-complete");
    page.append(el("p", "filename", name));
    const panel = el("div", "panel complete-panel");
    const heading = el("h1", "", complete ? "Paquet terminé" : "Séance terminée");
    heading.tabIndex = -1;
    const summary = progressScore(progress.summary);
    summary.setAttribute("role", "status");
    panel.append(heading, summary, ...progressDetails(progress.summary));
    panel.append(complete ? action("Réviser à nouveau", "restart", "button-primary")
      : action("Séance suivante", "next", "button-primary"));
    page.append(panel);
    if (progress.canUndo) page.append(action("Annuler", "undo", "button-text", "undo"));
    replace(page);
    if (focus) heading.focus();
    return;
  }
  if (focus === "answer") view.querySelector<HTMLElement>("#revealed-answer")?.focus();
  else if (focus) view.querySelector<HTMLButtonElement>('[data-action="' + focus + '"]')?.focus();
}

function showDeckChanged(): void {
  deck = null;
  const page = screen("Paquet modifié");
  page.append(el("p", "", "Ta progression est conservée. Demande au professeur de restaurer le paquet."));
  replace(page, true);
}

function showUnavailable(focus: boolean): void {
  showBack("Mes cours", "#/cours");
  replace(screen("Ressource indisponible"), focus);
}

async function openRoute(focus = false): Promise<void> {
  if (signingOut) return;
  clearView();
  const { signal } = navigation;
  const access = location.pathname === "/access" || location.pathname === "/alpha-access";
  if (access && ["#request-access", "#request", "#signup"].includes(location.hash)) {
    location.replace(contactUrl());
    return;
  }
  const route = currentRoute();
  const url = access ? "/api/session" : route.kind === "dashboard" ? "/api/courses?view=home" : route.kind === "courses" ? "/api/courses"
    : route.kind === "course" || route.kind === "simulation" ? courseApi(route.courseId)
    : route.kind === "deck" ? courseApi(route.courseId) + "/progress/" + encodeURIComponent(route.deckId)
    : route.kind === "progress" ? "/api/progress" + (route.studentId ? "/" + encodeURIComponent(route.studentId) : "")
      + (route.courseId ? "?course=" + encodeURIComponent(route.courseId) : "?view=courses")
      + (route.deckId ? "&deck=" + encodeURIComponent(route.deckId) : "")
    : "/api/session";
  showWait("Chargement…");
  try {
    const [response, profileResponse] = await Promise.all([
      request(url, { signal }),
      access ? undefined : request("/api/profile", { signal }),
    ]);
    if (signal.aborted) return;
    if (response.status === 401 || profileResponse?.status === 401) {
      if (access) showAccess(focus);
      else goToLogin(location.hash);
      return;
    }
    if (access && response.ok) {
      location.replace(dashboardUrl());
      return;
    }
    if (!profileResponse?.ok) throw new Error("Profile unavailable");
    const profile: Profile = await profileResponse.json();
    if (signal.aborted) return;
    setAuthenticated(true);
    updateAccount(profile, route);
    if (route.kind === "students") {
      if (profile.teacher || profile.students.length) showStudents(profile, focus);
      else showUnavailable(focus);
      return;
    }
    if (route.kind === "deck" && response.status === 409) {
      showBack("Retour au cours", courseLink(route.courseId));
      showDeckChanged();
      return;
    }
    if (route.kind === "progress" && route.courseId && route.deckId) {
      showBack("Retour au bilan", reportLink(route.studentId, route.courseId));
      if (response.status === 409) {
        replace(screen("Le contenu du paquet a changé."), focus);
        return;
      }
    }
    if (response.status === 404 || (route.kind === "missing" && response.ok)) {
      showUnavailable(focus);
      return;
    }
    if (!response.ok) throw new Error("Request failed");
    const value: unknown = await response.json();
    if (signal.aborted) return;
    if (route.kind === "dashboard" && (profile.teacher || profile.students.length)) {
      showTeacherHome(profile, (value as { recent: StudentActivity[] }).recent, focus);
    } else if (route.kind === "dashboard") {
      const home = value as { activity: DeckActivity[]; hasCourses: boolean };
      showStudentHome(profile.displayName, home.activity, home.hasCourses, focus);
    }
    else if (route.kind === "courses") showDashboard((value as { courses: Named[] }).courses, focus);
    else if (route.kind === "progress") {
      if (route.deckId) showCardsToReview(value as { title: string; cards: Card[] }, focus);
      else if (route.courseId) showProgress(value as ProgressReport, route.studentId, focus);
      else showProgressCourses(value as { name: string; courses: Named[] }, route.studentId, focus);
    }
    else if (route.kind === "course") showCourse(value as Course, focus);
    else if (route.kind === "simulation") {
      const simulation = catalogCourses.find(entry => entry.id === route.courseId)?.simulations
        ?.find(entry => entry.id === route.simulationId);
      if (!simulation) {
        showUnavailable(focus);
        return;
      }
      showBack("Retour au cours", courseLink(route.courseId));
      replace(simulationViews[simulation.id](signal, simulation.title), focus);
    } else if (route.kind === "deck") {
      const entry = value as { title: string; cards: unknown; progress: ReviewProgress | null };
      const valid = validateDeck(entry.cards);
      if (!valid.ok || valid.ignored) throw new Error("Invalid published deck");
      showBack("Retour au cours", courseLink(route.courseId));
      if (!entry.progress) {
        const page = screen(entry.title);
        for (const card of valid.cards) {
          const row = el("details", "panel portal-item");
          row.append(el("summary", "", card.question), el("p", "", card.answer));
          page.append(row);
        }
        replace(page, focus);
        return;
      }
      deck = { name: entry.title, cards: valid.cards, progress: entry.progress, url };
      const control = entry.progress.current === null ? "shuffle" : "reveal";
      showDeck(focus ? control : undefined);
    }
  } catch {
    if (signal.aborted) return;
    const page = screen("Chargement impossible");
    const retry = action("Réessayer", "retry");
    retry.addEventListener("click", () => void openRoute(true));
    page.append(retry);
    replace(page, focus);
  }
}

async function saveReview(current: TrackedDeck, name: ReviewAction): Promise<void> {
  const { signal } = navigation;
  const buttons = view.querySelectorAll<HTMLButtonElement>("button[data-action]");
  saving = true;
  message();
  for (const button of buttons) button.disabled = true;
  try {
    const response = await request(current.url, {
      signal, method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: name, revision: current.progress.revision }),
    });
    if (signal.aborted) return;
    if (response.status === 401) return goToLogin(location.hash);
    if (!response.ok && response.status !== 409) throw new Error("Review save failed");
    const progress: ReviewProgress | { error: "deck-changed" } = await response.json();
    if (signal.aborted) return;
    if ("error" in progress) return showDeckChanged();
    current.progress = progress;
    showDeck(response.ok && name === "undo" ? "answer" : "reveal");
    if (!response.ok) message("La progression a été actualisée. Vérifie la carte affichée.");
  } catch {
    if (!signal.aborted) {
      message("Enregistrement impossible. Réessaie avec le même bouton.");
      for (const button of buttons) button.disabled = false;
      view.querySelector<HTMLButtonElement>('[data-action="' + name + '"]')?.focus();
    }
  } finally {
    if (!signal.aborted) saving = false;
  }
}

view.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-action]") : null;
  const name = button?.dataset.action;
  if (!deck || saving) return;
  if (name === "reveal") showDeck("answer");
  else if (name === "ordered" || name === "shuffle" || name === "known" ||
    name === "again" || name === "undo" || name === "next" || name === "restart") {
    void saveReview(deck, name);
  }
});

document.addEventListener("pointerdown", event => {
  if (account.open && !event.composedPath().includes(account)) account.open = false;
});

logout.addEventListener("click", async () => {
  if (signingOut) return;
  signingOut = true;
  clearView();
  logout.disabled = true;
  showWait("Déconnexion…");
  try {
    const response = await request("/api/session", { method: "DELETE" });
    if (!response.ok) throw new Error("Sign-out failed");
    tabs?.postMessage("signed-out");
    goToLogin();
  } catch {
    replace(screen("Déconnexion impossible"), true);
    account.open = true;
    message("Réessaie avec « Se déconnecter ».");
  } finally {
    logout.disabled = false;
    signingOut = false;
  }
});

document.querySelector("#portal-brand-icon")!.append(icon("brain"));
back.prepend(icon("arrowLeft"));
document.querySelector("#portal-account-icon")!.append(icon("user"));
logout.prepend(icon("logout"));
document.querySelector("#portal-skip")!.addEventListener("click", (event) => {
  event.preventDefault();
  main.focus();
});
tabs?.addEventListener("message", (event) => {
  if (event.data === "signed-out") goToLogin();
  else if (event.data === "signed-in") void openRoute();
});
window.addEventListener("hashchange", () => void openRoute(true));
window.addEventListener("pagehide", clearView);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void openRoute();
});
window.addEventListener("focus", async () => {
  if (!authenticated || signingOut) return;
  const { signal } = navigation;
  try {
    const response = await request("/api/session", { signal });
    if (!signal.aborted && response.status === 401) goToLogin();
  } catch {
    // A network error does not establish that the session has ended.
  }
});
void openRoute();
