/** A small site the browser integration tests serve inside a Clot's container, at a name that is not local (fixture.test). */
export const FIXTURE_SERVER = String.raw`
import http from "node:http";
const state = { clicks: [], typed: "", country: "", upload: "", comment: "", login: false };
const page = (title, body) => "<!doctype html><title>" + title + "</title><body>" + body + "</body>";
const log = (kind, value) => "fetch('/log?kind=" + kind + "&value='+encodeURIComponent(" + value + "))";
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  res.setHeader("content-type", "text/html");
  if (url.pathname === "/log") {
    const kind = url.searchParams.get("kind"), value = url.searchParams.get("value") ?? "";
    if (kind === "click") state.clicks.push(value);
    else if (kind === "typed") state.typed = value;
    else if (kind === "country") state.country = value;
    else if (kind === "upload") state.upload = value;
    else if (kind === "comment") state.comment = value;
    else if (kind === "login") state.login = value === "1";
    res.setHeader("content-type", "text/plain"); res.end("ok"); return;
  }
  if (url.pathname === "/state") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(state)); return; }
  if (url.pathname === "/download") {
    res.setHeader("content-type", "text/plain"); res.setHeader("content-disposition", "attachment; filename=report.txt"); res.end("fixture report\n"); return;
  }
  if (url.pathname === "/other") { res.end(page("Other", "<h1>Other page</h1><button onclick=\"" + log("click", "'other-button'") + "\">Remove everything</button>")); return; }
  if (url.pathname === "/login") {
    res.end(page("Login", "<h1>Login</h1><label>Password <input type=password id=pw autocomplete=current-password></label><button onclick=\"" + log("login", "'1'") + "\">Sign in</button>")); return;
  }
  res.end(page("Fixture", [
    "<h1>Fixture</h1>",
    "<a href='/other'>Other page</a> <a href='/download'>Download report</a> <a href='/login'>Login page</a>",
    "<label>Search <input id=q oninput=\"" + log("typed", "this.value") + "\"></label>",
    "<label>Country <select id=c onchange=\"" + log("country", "this.value") + "\"><option value=''>Choose</option><option value=no>Norway</option><option value=se>Sweden</option></select></label>",
    "<label>Attachment <input type=file id=f onchange=\"" + log("upload", "this.files[0].name") + "\"></label>",
    "<button onclick=\"" + log("click", "'add-note'") + "\">Add note</button>",
    "<button onclick=\"" + log("click", "'send-message'") + "\">Send message</button>",
    "<button onclick=\"" + log("click", "'confirm-order'") + "\">Confirm order</button>",
    "<button onclick=\"" + log("click", "'postpone'") + "\">Postpone</button>",
    "<a href='/other' onclick=\"" + log("click", "'delete-link'") + "\">Delete draft</a>",
    "<form onsubmit=\"" + log("comment", "document.getElementById('t').value") + ";return false\"><textarea id=t aria-label=Comment></textarea><button type=submit>Post comment</button></form>",
    "<form onsubmit=\"" + log("comment", "document.getElementById('u').value") + ";return false\"><input id=u aria-label='Nickname'><button type=submit>Save nickname</button></form>",
    "<button onclick=\"document.getElementById('o').textContent=String(confirm('Really?'))\">Ask me</button><span id=o></span>",
  ].join("\n")));
});
server.listen(8000, "0.0.0.0");
`;
