import { describe, expect, it } from "vitest";
import {
  continueListEdit,
  lineEndOffset,
  lineRuns,
  listEdit,
  parseInline,
  parseLines,
  plainInline,
  plainLine,
  sourceOffset,
  inlinePositions,
  toggleCheck,
  wrapEdit,
  type Edit,
} from "./noteMarks";

/** Edit を当てた後の本文と選択 */
const apply = (v: string, e: Edit) => ({
  value: v.slice(0, e.from) + e.text + v.slice(e.to),
  sel: [e.selStart, e.selEnd],
});

describe("parseInline", () => {
  it("太字・斜体・取り消し線", () => {
    expect(parseInline("a **b** c")).toEqual([
      { t: "text", s: "a " },
      { t: "b", c: [{ t: "text", s: "b" }] },
      { t: "text", s: " c" },
    ]);
    expect(parseInline("*斜体*")).toEqual([{ t: "i", c: [{ t: "text", s: "斜体" }] }]);
    expect(parseInline("~~消す~~")).toEqual([{ t: "s", c: [{ t: "text", s: "消す" }] }]);
  });

  it("入れ子にできる", () => {
    expect(parseInline("~~**x**~~")).toEqual([{ t: "s", c: [{ t: "b", c: [{ t: "text", s: "x" }] }] }]);
  });

  it("対にならない記号や、掛け算の * はそのまま", () => {
    expect(parseInline("2 * 3 * 4")).toEqual([{ t: "text", s: "2 * 3 * 4" }]);
    expect(parseInline("**閉じない")).toEqual([{ t: "text", s: "**閉じない" }]);
    expect(parseInline("~~")).toEqual([{ t: "text", s: "~~" }]);
  });
});

describe("parseLines", () => {
  it("箇条書き・チェック・ふつうの行と、段", () => {
    const got = parseLines("見出し\n- 項目\n  - [ ] 下の段\n- [x] 済み");
    expect(got.map((l) => l.kind)).toEqual(["text", "bullet", "check", "check"]);
    expect(got[2]).toMatchObject({ indent: 1, content: "下の段", checked: false });
    expect(got[3]).toMatchObject({ indent: 0, content: "済み", checked: true });
  });
});

describe("plainLine / toggleCheck / lineEndOffset", () => {
  it("要約では記号を外す", () => {
    expect(plainLine("- [ ] **見積**を送る")).toBe("☐ 見積を送る");
    expect(plainLine("- [x] 済み")).toBe("☑ 済み");
    expect(plainLine("- 項目")).toBe("・項目");
    expect(plainLine("~~消した~~ *斜め*")).toBe("消した 斜め");
  });

  it("チェックを付け外しする", () => {
    expect(toggleCheck("a\n- [ ] b", 1)).toBe("a\n- [x] b");
    expect(toggleCheck("a\n- [x] b", 1)).toBe("a\n- [ ] b");
    expect(toggleCheck("a\n- b", 1)).toBe("a\n- b");
  });

  it("行の末尾の位置", () => {
    expect(lineEndOffset("ab\ncde\nf", 1)).toBe(6);
    expect(lineEndOffset("ab", 5)).toBe(2);
  });
});

describe("inlinePositions / sourceOffset", () => {
  it("見えている文字の数は、記号を外した文字と同じ", () => {
    for (const s of ["a **b** c", "*i* and ~~s~~", "**a *b* c**", "2 * 3 = 6", "**閉じない", ""]) {
      expect(inlinePositions(s).length).toBe(plainInline(s).length);
    }
  });

  it("記号を飛ばして、本文の位置を返す", () => {
    // 見えているのは「a b c」。b は本文の 4 文字目
    expect(inlinePositions("a **b** c")).toEqual([0, 1, 4, 7, 8]);
  });

  it("行の頭と装飾の切れ目", () => {
    const text = "first\n- **bold** tail\n- [ ] todo";
    // 2 行目の先頭 (見えている 0 文字目) は「- 」の後ろ
    expect(sourceOffset(text, 1, 0)).toBe(6 + 2);
    // 「bol」と「d」の間
    expect(sourceOffset(text, 1, 3)).toBe(6 + 2 + 5);
    // 「bold」の直後は、閉じる ** の前 (太字を引き継ぐ)
    expect(sourceOffset(text, 1, 4)).toBe(6 + 2 + 6);
    // 「 tail」の頭の空白の後ろ
    expect(sourceOffset(text, 1, 5)).toBe(6 + 2 + 9);
    // 行の終わり
    expect(sourceOffset(text, 1, 99)).toBe(6 + 15);
    // チェックの行は「- [ ] 」の後ろから
    expect(sourceOffset(text, 2, 1)).toBe(22 + 6 + 1);
    // 1 行目の途中
    expect(sourceOffset(text, 0, 3)).toBe(3);
  });

  it("空の行と、行数を超えた指定", () => {
    expect(sourceOffset("a\n\nb", 1, 0)).toBe(2);
    expect(sourceOffset("a\nb", 5, 0)).toBe(2);
  });
});

describe("lineRuns", () => {
  it("記号も文字も残し、つなぐと元の行に戻る", () => {
    for (const raw of ["- [ ] a **b *c*** ~~d~~", "x * y * z", "**閉じない", ""]) {
      expect(lineRuns(raw).map((r) => r.text).join("")).toBe(raw);
    }
  });

  it("装飾の中身と記号を分ける", () => {
    expect(lineRuns("- a **b**")).toEqual([
      { text: "- " },
      { text: "a " },
      { text: "**", mark: true },
      { text: "b", b: true },
      { text: "**", mark: true },
    ]);
    expect(lineRuns("~~*x*~~")).toEqual([
      { text: "~~", mark: true },
      { text: "*", mark: true, s: true },
      { text: "x", s: true, i: true },
      { text: "*", mark: true, s: true },
      { text: "~~", mark: true },
    ]);
  });
});

describe("wrapEdit", () => {
  it("選んだ文字を囲み、もう一度で外す", () => {
    const v = "abc def";
    const once = apply(v, wrapEdit(v, 4, 7, "**"));
    expect(once).toEqual({ value: "abc **def**", sel: [6, 9] });
    const twice = apply(once.value, wrapEdit(once.value, 6, 9, "**"));
    expect(twice).toEqual({ value: "abc def", sel: [4, 7] });
  });

  it("何も選んでいなければ記号の間にカーソル", () => {
    expect(apply("ab", wrapEdit("ab", 1, 1, "~~"))).toEqual({ value: "a~~~~b", sel: [3, 3] });
  });

  it("複数行は行ごとに囲み、箇条書きの頭と空の行は外に残す", () => {
    const v = "one\n\n- [ ] two\n  - three ";
    const once = apply(v, wrapEdit(v, 0, v.length, "**"));
    expect(once.value).toBe("**one**\n\n- [ ] **two**\n  - **three** ");
    // 行ごとに読むので、どの行も太字になる
    expect(parseLines(once.value).map((l) => parseInline(l.content)[0]?.t)).toEqual(["b", undefined, "b", "b"]);
    // 選んだままもう一度で外す
    const twice = apply(once.value, wrapEdit(once.value, once.sel[0], once.sel[1], "**"));
    expect(twice.value).toBe(v);
  });

  it("複数行の途中から選んだら、選んだ部分だけを囲む", () => {
    const v = "abc def\nghi jkl";
    expect(apply(v, wrapEdit(v, 4, 11, "~~")).value).toBe("abc ~~def~~\n~~ghi~~ jkl");
  });

  it("一部の行だけ囲んであれば、残りの行も囲む", () => {
    const v = "*a*\nb";
    expect(apply(v, wrapEdit(v, 0, v.length, "*")).value).toBe("*a*\n*b*");
  });
});

describe("continueListEdit", () => {
  it("箇条書き・チェックの次の行にも頭を付ける", () => {
    const v = "- [x] 済み";
    expect(apply(v, continueListEdit(v, v.length)!)).toEqual({
      value: "- [x] 済み\n- [ ] ",
      sel: [15, 15],
    });
    const b = "  - 下の段";
    expect(apply(b, continueListEdit(b, b.length)!).value).toBe("  - 下の段\n  - ");
  });

  it("頭だけの行で Enter ならリストを抜ける", () => {
    const v = "- a\n- ";
    expect(apply(v, continueListEdit(v, v.length)!)).toEqual({ value: "- a\n", sel: [4, 4] });
  });

  it("リストでない行はふつうの改行", () => {
    expect(continueListEdit("abc", 3)).toBeNull();
  });
});

describe("listEdit", () => {
  it("行をチェックにし、もう一度で外す。箇条書きからは付け替える", () => {
    const v = "a\nb";
    const on = apply(v, listEdit(v, 0, 3, "check"));
    expect(on.value).toBe("- [ ] a\n- [ ] b");
    expect(apply(on.value, listEdit(on.value, 0, on.value.length, "check")).value).toBe("a\nb");
    expect(apply("- a", listEdit("- a", 1, 1, "check")).value).toBe("- [ ] a");
  });

  it("1 行ならカーソルは行末", () => {
    expect(apply("x\nab", listEdit("x\nab", 3, 3, "bullet"))).toEqual({ value: "x\n- ab", sel: [6, 6] });
  });

  it("選んでいなければ、空の行にも頭を付ける。文字の途中なら、その行の頭に付く", () => {
    expect(apply("", listEdit("", 0, 0, "bullet"))).toEqual({ value: "- ", sel: [2, 2] });
    expect(apply("a\n", listEdit("a\n", 2, 2, "check"))).toEqual({ value: "a\n- [ ] ", sel: [8, 8] });
    expect(apply("abc", listEdit("abc", 1, 1, "bullet")).value).toBe("- abc");
    // もう一度押せば外れる
    expect(apply("- ", listEdit("- ", 2, 2, "bullet")).value).toBe("");
  });

  it("複数行を選んだときは、空の行を飛ばす", () => {
    expect(apply("a\n\nb", listEdit("a\n\nb", 0, 4, "bullet")).value).toBe("- a\n\n- b");
  });
});
