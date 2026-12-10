/**
 * Parent page for each route — the "up" direction of the site structure.
 *
 * The navbar's back button navigates here instead of using browser history.
 * History goes to whatever page the visitor saw last (a shared link from
 * chat, a search result, the same page twice), which is not "back" in the
 * site's own hierarchy. Going to the parent page is predictable: from a
 * resource you land on Browse, from Browse you land on Home.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function backHref(pathname: string, search = ""): string {
  const path = pathname.replace(/\/+$/, "") || "/";

  if (path.startsWith("/resource/")) return "/browse";
  if (path === "/browse") return "/";
  if (path === "/upload") return "/browse";
  if (path === "/profile") return "/browse";
  if (path === "/admin") return "/";
  if (path === "/login/forgot-password") return "/login";
  if (path === "/signup") return "/login";
  if (path === "/auth/reset-password") return "/login";
  if (path === "/report") {
    // A report is about one resource: return to it. A bare /report has no
    // parent of its own, so Browse is the sensible place.
    const id = new URLSearchParams(search).get("resourceId");
    return id && UUID_RE.test(id) ? `/resource/${id}` : "/browse";
  }

  // Everything else (Home, Contact, Login, Privacy, Terms, Offline, …) sits
  // directly under Home.
  return "/";
}
