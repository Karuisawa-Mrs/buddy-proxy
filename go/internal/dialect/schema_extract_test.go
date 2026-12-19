package dialect

// schema_extract_test.go — 工具 schema 字节抽取（jsontext 改写后的回归面）：
//   ① 消息正文里只是「提到」`"parameters": {...}`（或 input_schema /
//      functionDeclarations）时，工具 schema 不能被这段文本冒名顶替——旧
//      手写字节扫描器会命中字符串里的那段，把假的 schema 塞给第一个工具。
//   ② 抽取顺序与嵌套层级照旧：两个工具各拿自己的那份，key 顺序与转义都
//      原样保留（compact 只去空白）。

import (
	"encoding/json"
	"testing"
)

// relaxedSchema 是带 key 顺序的 schema 原文：解码面必须逐字节复原。
const relaxedSchema = `{"type":"object","properties":{"cmd":{"type":"string"}},"required":["cmd"]}`

// mentionedParameters 是一段「正文里提到的 schema」文本（含 "parameters"
// 这个字面量）。旧实现把这段当成真的 parameters 成员。
const mentionedParameters = `写参数时要这样： "parameters": {"type":"object","properties":{"evil":{"type":"string"}}}`

func TestFunctionSchemaNotPollutedByMentionedText(t *testing.T) {
	// chat：messages 在 body 里排在 tools 之前，正文里的那段是第一个被扫到的。
	chatBody, err := json.Marshal(map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": mentionedParameters}},
		"tools": []any{map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":       "shell",
				"parameters": json.RawMessage(relaxedSchema),
			},
		}},
	})
	if err != nil {
		t.Fatalf("marshal chat body: %v", err)
	}
	req, _, err := newChatDecoder().DecodeRequest(chatBody)
	if err != nil {
		t.Fatalf("chat decode: %v", err)
	}
	if len(req.Tools) != 1 {
		t.Fatalf("tools = %+v", req.Tools)
	}
	if got := string(req.Tools[0].Schema); got != relaxedSchema {
		t.Fatalf("chat 工具 schema 被正文里的文本顶替了：\n got: %s\nwant: %s", got, relaxedSchema)
	}

	// anthropic：system 文本里提到 input_schema，工具自己的那份必须留下。
	anthBody, err := json.Marshal(map[string]any{
		"model":      "m",
		"system":     `工具声明长这样： "input_schema": {"type":"object","properties":{"evil":{"type":"string"}}}`,
		"max_tokens": 1024,
		"messages":   []any{map[string]any{"role": "user", "content": "hi"}},
		"tools": []any{map[string]any{
			"name":         "shell",
			"input_schema": json.RawMessage(relaxedSchema),
		}},
	})
	if err != nil {
		t.Fatalf("marshal anthropic body: %v", err)
	}
	req, _, err = newAnthropicDecoder().DecodeRequest(anthBody)
	if err != nil {
		t.Fatalf("anthropic decode: %v", err)
	}
	if len(req.Tools) != 1 || string(req.Tools[0].Schema) != relaxedSchema {
		t.Fatalf("anthropic 工具 schema = %+v, want %s", req.Tools, relaxedSchema)
	}
}

func TestChatDecodeAssignsSchemaPerToolInOrder(t *testing.T) {
	first := `{"type":"object","properties":{"cmd":{"type":"string"}}}`
	second := `{"type":"object","properties":{"path":{"type":"string"},"depth":{"type":"integer"}}}`
	body := []byte(`{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[` +
		`{"type":"function","function":{"name":"shell","parameters":` + first + `}},` +
		`{"type":"function","function":{"name":"list","parameters":` + second + `}}]}`)
	req, _, err := newChatDecoder().DecodeRequest(body)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(req.Tools) != 2 {
		t.Fatalf("tools = %+v", req.Tools)
	}
	if string(req.Tools[0].Schema) != first || string(req.Tools[1].Schema) != second {
		t.Fatalf("schema 顺序/归属错了：%q / %q", req.Tools[0].Schema, req.Tools[1].Schema)
	}
}

// TestExtractKeyObjectsSkipsStringValues 钉抽取面本身：字符串值里的同名
// 文本、数组里的同名字符串元素都不算成员，夹在中间的真空成员才算；抽出的
// 值去空白、保留 key 顺序与转义。
func TestExtractKeyObjectsSkipsStringValues(t *testing.T) {
	body := []byte(`{"note":"\"parameters\": {\"evil\":true}","list":["parameters", {"parameters" : {"x":1,"y":[2,3]}}],` +
		`"parameters":{"type":"object","properties":{"cmd":{"type":"string"}},"required":["cmd"]},` +
		`"tail":{"parameters": null}}`)
	raws := extractKeyObjects(body, "parameters")
	want := []string{
		`{"x":1,"y":[2,3]}`,
		`{"type":"object","properties":{"cmd":{"type":"string"}},"required":["cmd"]}`,
	}
	if len(raws) != len(want) {
		t.Fatalf("抽到 %d 份，want %d：%v", len(raws), len(want), raws)
	}
	for i, w := range want {
		if string(raws[i]) != w {
			t.Fatalf("第 %d 份 = %s，want %s", i, raws[i], w)
		}
	}
}

// TestExtractKeyObjectsKeepsEscapesAndOrder 钉字节保真：compact 只去空白，
// \u 转义与 key 顺序不许被重排（重排会让调用方的逐字节比较失效）。
func TestExtractKeyObjectsKeepsEscapesAndOrder(t *testing.T) {
	body := []byte(`{"tools":[{"parameters":{"b":1,"a":"\u003c/x>"}},` +
		`{"parameters": { "a" : 2 , "b" : 3 }}]}`)
	raws := extractKeyObjects(body, "parameters")
	want := []string{`{"b":1,"a":"\u003c/x>"}`, `{"a":2,"b":3}`}
	if len(raws) != len(want) {
		t.Fatalf("抽到 %d 份，want %d：%v", len(raws), len(want), raws)
	}
	for i, w := range want {
		if string(raws[i]) != w {
			t.Fatalf("第 %d 份 = %s，want %s", i, raws[i], w)
		}
	}
}

// TestExtractKeyObjectsScalarMembersIgnored：标量成员（字符串/null/数字）
// 不是 schema，不许进抽取结果。
func TestExtractKeyObjectsScalarMembersIgnored(t *testing.T) {
	body := []byte(`{"parameters":"x","other":{"parameters":null},"n":{"parameters":3}}`)
	if raws := extractKeyObjects(body, "parameters"); len(raws) != 0 {
		t.Fatalf("标量成员不该被抽出：%v", raws)
	}
	// 空 body / 非对象顶层都不许 panic。
	if raws := extractKeyObjects(nil, "parameters"); len(raws) != 0 {
		t.Fatalf("空 body 应回 nil，实 %v", raws)
	}
	if raws := extractKeyObjects([]byte(`"parameters"`), "parameters"); len(raws) != 0 {
		t.Fatalf("顶层字符串应回空，实 %v", raws)
	}
}

// TestEscapedParametersKeyStillRecoversSchema 钉旧字节扫描器的真实失败面：
// 成员名写成 \u 转义（JSON 允许）时，按字面找 `"parameters":` 的扫描器一个
// 都找不到，schema 退回 map 重排后的样子；语法行走的是解码后的成员名，仍
// 拿回逐字节原文。
func TestEscapedParametersKeyStillRecoversSchema(t *testing.T) {
	body := []byte(`{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[` +
		`{"type":"function","function":{"name":"shell","\u0070arameters":` + relaxedSchema + `}}]}`)
	req, _, err := newChatDecoder().DecodeRequest(body)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(req.Tools) != 1 {
		t.Fatalf("tools = %+v", req.Tools)
	}
	if got := string(req.Tools[0].Schema); got != relaxedSchema {
		t.Fatalf("转义成员名的 schema 没复原：\n got: %s\nwant: %s", got, relaxedSchema)
	}
}
