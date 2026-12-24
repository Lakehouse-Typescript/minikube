import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isMinikubeError } from "../src/errors.js";
import { renderTemplate } from "../src/util/gotemplate.js";

// Expected values come from running the same templates with Go's text/template.
describe("Go templates", () => {
  const cases: [string, unknown, string][] = [
    ["{{.A}}-{{.B.C}}", { A: 1, B: { C: "x" } }, "1-x"],
    ["a {{- 1 -}} b", {}, "a1b"],
    ["{{if .A}}yes{{else if .B}}maybe{{else}}no{{end}}", { A: 0, B: "" }, "no"],
    ["{{if and .A (not .B)}}x{{end}}", { A: true, B: false }, "x"],
    ["{{range $i, $v := .L}}{{$i}}={{$v}};{{else}}none{{end}}", { L: ["a", "b"] }, "0=a;1=b;"],
    ["{{range .L}}x{{else}}none{{end}}", { L: [] }, "none"],
    ["{{range $k, $v := .M}}{{$k}}:{{$v}} {{end}}", { M: { b: 2, a: 1 } }, "a:1 b:2 "],
    ["{{with .A}}[{{.}}]{{end}}{{with .Z}}no{{else}}empty{{end}}", { A: "v", Z: "" }, "[v]empty"],
    ["{{eq .A \"x\" \"y\"}} {{ne .A \"y\"}} {{lt 1 2}} {{ge 2 2}}", { A: "y" }, "true false true true"],
    ["{{printf \"%s-%d-%v\" .A 3 true}}", { A: "z" }, "z-3-true"],
    ["{{$x := .A}}{{$x}}{{$x = \"n\"}}{{$x}}", { A: "o" }, "on"],
    ["{{index .M \"k\"}}{{index .L 1}}", { M: { k: "v" }, L: ["a", "b"] }, "vb"],
    ["{{len .L}}{{/* comment */}}", { L: [1, 2, 3] }, "3"],
    ["{{.A | printf \"%q\"}}", { A: "s" }, '"s"'],
  ];
  for (const [source, data, expected] of cases) {
    it(source, () => assert.equal(renderTemplate(source, data), expected));
  }

  it("reports syntax errors", () => {
    for (const source of ["{{", "{{if .A}}", "{{end}}", "{{.A | }}", "{{nope}}"]) {
      assert.throws(() => renderTemplate(source, {}), (error) => isMinikubeError(error, "MK_TEMPLATE"), source);
    }
  });
});
