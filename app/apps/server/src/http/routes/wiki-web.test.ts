import { describe, expect, it } from "vitest";
import { linkifyWikiHtml, safeNextPath, scoreNoteMatch } from "./wiki-web.js";

describe("wiki-web helpers", () => {
  it("keeps login redirects strictly inside /wiki", () => {
    expect(safeNextPath("/wiki")).toBe("/wiki");
    expect(safeNextPath("/wiki/find?q=%EA%B9%80%EB%8C%80%EB%A6%AC")).toBe("/wiki/find?q=%EA%B9%80%EB%8C%80%EB%A6%AC");
    expect(safeNextPath("https://evil.example/phish")).toBe("/wiki");
    expect(safeNextPath("//evil.example")).toBe("/wiki");
    expect(safeNextPath("/api/auth")).toBe("/wiki");
  });

  it("ranks exact stem matches above partial path matches", () => {
    const exact = scoreNoteMatch("김대리", { title: "Kim", rel_path: "22. Entities/김대리.md" });
    const titleHit = scoreNoteMatch("김대리", { title: "김대리", rel_path: "people/kim.md" });
    const partial = scoreNoteMatch("김대리", { title: "회의", rel_path: "notes/김대리-미팅.md" });
    const miss = scoreNoteMatch("김대리", { title: "Welcome", rel_path: "Welcome.md" });
    expect(exact).toBeGreaterThan(titleHit);
    expect(titleHit).toBeGreaterThan(partial);
    expect(partial).toBeGreaterThan(0);
    expect(miss).toBe(0);
  });

  it("turns inert wikilink spans into clickable /wiki/find links", () => {
    const out = linkifyWikiHtml('<p>참고: <span class="wikilink">김대리</span> 및 <span class="wikilink">A&#38;B|별칭</span></p>', "org1");
    expect(out).toBe(
      '<p>참고: <a class="wikilink" href="/wiki/find?q=%EA%B9%80%EB%8C%80%EB%A6%AC&org=org1">김대리</a> 및 <a class="wikilink" href="/wiki/find?q=A%26B&org=org1">A&#38;B|별칭</a></p>',
    );
  });
});
