import { describe, expect, it } from "vitest";
import {
  buildFolderTree,
  buildVaultGraphData,
  extractFrontmatter,
  extractOutline,
  injectHeadingIds,
  linkifyWikiHtml,
  safeNextPath,
  scoreNoteMatch,
  type WikiNoteRow,
} from "./wiki-web.js";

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
    const out = linkifyWikiHtml(
      '<p>참고: <span class="wikilink">김대리</span> 및 <span class="wikilink">A&#38;B|별칭</span></p>',
      "org1",
    );
    expect(out).toBe(
      '<p>참고: <a class="wikilink" href="/wiki/find?q=%EA%B9%80%EB%8C%80%EB%A6%AC&org=org1">김대리</a> 및 <a class="wikilink" href="/wiki/find?q=A%26B&org=org1">A&#38;B|별칭</a></p>',
    );
  });

  it("parses frontmatter properties and strips them from body", () => {
    const md = `---\ntitle: 김대리\nrole: "회계팀"\ntags: [업무, 정산]\n---\n\n# 본문\n내용입니다.`;
    const { props, body } = extractFrontmatter(md);
    expect(props).toEqual([
      { key: "title", value: "김대리" },
      { key: "role", value: "회계팀" },
      { key: "tags", value: "[업무, 정산]" },
    ]);
    expect(body.trim()).toBe("# 본문\n내용입니다.");
  });

  it("extracts headings outside code fences and injects matching ids", () => {
    const md = "# 개요\n```md\n# 주석\n```\n## 상세\n## 상세\n";
    const outline = extractOutline(md);
    expect(outline).toEqual([
      { level: 1, text: "개요", id: "개요" },
      { level: 2, text: "상세", id: "상세" },
      { level: 2, text: "상세", id: "상세-1" },
    ]);
    expect(injectHeadingIds("<h1>개요</h1><h2>상세</h2><h2>상세</h2>", outline)).toBe(
      '<h1 id="개요">개요</h1><h2 id="상세">상세</h2><h2 id="상세-1">상세</h2>',
    );
  });

  it("builds a folder-first nested tree from rel_path", () => {
    const mk = (id: string, rel_path: string): WikiNoteRow => ({
      id,
      doc_id: id,
      vault_id: "v1",
      vault_name: "OUROLABS",
      org_id: "o1",
      org_name: "OUROLABS",
      title: null,
      rel_path,
      updated_at: "2026-12-20T00:00:00Z",
      encrypted: false,
    });
    const tree = buildFolderTree([mk("1", "Welcome.md"), mk("2", "Concepts/Notes.md")]);
    expect(tree.children.map((c) => `${c.kind}:${c.name}`)).toEqual(["folder:Concepts", "file:Welcome"]);
  });

  it("matches Korean names ignoring whitespace and parenthetical suffixes", () => {
    expect(scoreNoteMatch("정동회계법인", { title: null, rel_path: "22. Entities/정동 회계법인.md" })).toBe(100);
    expect(scoreNoteMatch("김대리", { title: null, rel_path: "22. Entities/김대리 (정동).md" })).toBe(95);
  });

  it("caps global vault graph at 80 nodes while preserving the active node", () => {
    const notes: WikiNoteRow[] = Array.from({ length: 120 }, (_, i) => ({
      id: `n${i}`,
      doc_id: `n${i}`,
      vault_id: "v1",
      vault_name: "Accord Wiki",
      org_id: "o1",
      org_name: "Accord Wiki",
      title: `Note ${i}`,
      rel_path: `Note ${i}.md`,
      updated_at: "2026-12-20T00:00:00Z",
      encrypted: false,
    }));
    const edges = [{ from_doc: "n0", to_title: "Note 1" }];
    const g = buildVaultGraphData(notes, edges, "n119");
    expect(g.nodes).toHaveLength(80);
    expect(g.totalNodes).toBe(120);
    expect(g.nodes.some((n) => n.id === "n119")).toBe(true);
  });
});
