import { el } from "./review-view.ts";
import { icon } from "./icons.ts";
import { methodSheetTitle, type Course, type Resource } from "./lite-catalog.ts";

const courseDate = new Intl.DateTimeFormat("fr-BE", { dateStyle: "long", timeZone: "UTC" });

function link(label: string, href: string, classes = ""): HTMLAnchorElement {
  const element = el("a", classes, label);
  element.href = href;
  return element;
}

export function courseRow(title: string, href: string, resource?: Resource, downloadHref = href): HTMLLIElement {
  const item = el("li", "panel portal-item");
  const layout = el("div", "portal-resource-row " + (resource ? "lite-document-row" : "lite-navigation-row"));
  const label = resource ? "Ouvrir dans un nouvel onglet" : "Ouvrir";
  const open = link(resource ? "Ouvrir" : "", href, "button button-small button-outline");
  open.setAttribute("aria-label", label + " — " + title);
  open.append(icon(resource ? "arrowUpRight" : "chevronRight"));
  layout.append(el("span", "portal-resource-name", title));
  if (resource) {
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    const download = link("Télécharger", downloadHref, "button button-small button-outline portal-download");
    download.setAttribute("aria-label", "Télécharger — " + title);
    download.download = resource.path.split("/").at(-1)!;
    download.title = "Télécharger";
    download.append(icon("download"));
    const actions = el("div", "portal-document-actions");
    actions.append(open, download);
    layout.append(actions);
  } else {
    open.classList.add("lite-chevron");
    open.title = label;
    layout.append(open);
  }
  item.append(layout);
  return item;
}

export function coursePage(course: Course, links: {
  simulation(id: string): string;
  deck(id: string): string;
  document(resource: Resource): string;
  download?(resource: Resource): string;
}): HTMLElement {
  const page = el("section", "portal-page");
  page.append(el("h1", "", course.title));
  function documentItem(resource: Resource): HTMLLIElement {
    const href = links.document(resource);
    return courseRow(resource.title, href, resource, links.download?.(resource) ?? href);
  }
  const updated = el("p", "lite-course-updated", "Dernière mise à jour : ");
  const date = el("time", "", courseDate.format(new Date(course.updatedOn)));
  date.dateTime = course.updatedOn;
  updated.append(date);
  page.append(updated);
  if (course.simulations?.length) {
    const section = el("section", "portal-section");
    section.append(el("h2", "", "Exemples interactifs"));
    for (const chapter of new Set(course.simulations.map(({ title }) => title.split(" • ")[0]))) {
      const group = el("div", "lite-correction-month");
      const list = el("ul", "portal-list");
      for (const simulation of course.simulations) {
        if (simulation.title.split(" • ")[0] === chapter) list.append(courseRow(simulation.title, links.simulation(simulation.id)));
      }
      group.append(el("h4", "lite-subheading", chapter), list);
      section.append(group);
    }
    page.append(section);
  }
  for (const [label, resources, isDeck] of [
    ["Flashcards", course.decks, true],
    [methodSheetTitle, course.sheets, false],
  ] as const) {
    if (!resources.length) continue;
    const section = el("section", "portal-section");
    section.append(el("h2", "", label));
    const groups = isDeck ? [course.decks.filter(deck => deck.scope === "course"), course.decks.filter(deck => deck.scope === "chapter")] : [resources];
    for (const [index, group] of groups.filter(group => group.length).entries()) {
      if (index) section.append(el("hr", "lite-deck-divider"));
      const list = el("ul", "portal-list");
      for (const entry of group) {
        list.append(isDeck ? courseRow(entry.title, links.deck(entry.id))
          : documentItem(entry));
      }
      section.append(list);
    }
    page.append(section);
  }
  if (course.corrections.length) {
    const section = el("section", "portal-section");
    section.append(el("h2", "", "Corrigés"));
    const monthName = new Intl.DateTimeFormat("fr-BE", { month: "long", timeZone: "UTC" });
    for (const [kind, label] of [["chapter", "Exercices"], ["bilan", "Bilans"], ["examen", "Examens"]] as const) {
      const entries = course.corrections.filter(entry => entry.kind === kind);
      if (!entries.length) continue;
      const group = el("section", "lite-correction-group");
      group.dataset.correctionKind = kind;
      group.append(el("h3", "", label));
      const months = kind === "chapter" ? [null] : [...new Set(entries.flatMap(entry => entry.kind === "chapter" ? [] : [entry.month]))].sort((a, b) => a - b);
      for (const month of months) {
        const subgroup = el("div", "lite-correction-month");
        if (month !== null) {
          subgroup.dataset.month = String(month);
          const name = monthName.format(new Date(Date.UTC(2000, month - 1, 1)));
          subgroup.append(el("h4", "lite-subheading", name.charAt(0).toUpperCase() + name.slice(1)));
        }
        const list = el("ul", "portal-list");
        for (const entry of entries) {
          if (month !== null && (entry.kind === "chapter" || entry.month !== month)) continue;
          list.append(documentItem(entry));
        }
        subgroup.append(list);
        group.append(subgroup);
      }
      section.append(group);
    }
    page.append(section);
  }
  return page;
}
