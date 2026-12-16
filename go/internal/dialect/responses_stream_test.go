package dialect

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"agentfacade/internal/ir"
)

type sseOutFrame struct {
	Event string
	Data  map[string]any
}

func parseSSEOutFrames(t *testing.T, raw string) []sseOutFrame {
	t.Helper()
	var frames []sseOutFrame
	var curEvent string
	var dataLines []string
	flush := func() {
		if len(dataLines) == 0 {
			curEvent = ""
			return
		}
		payload := strings.Join(dataLines, "\n")
		dataLines = nil
		ev := curEvent
		curEvent = ""
		if strings.TrimSpace(payload) == "[DONE]" {
			frames = append(frames, sseOutFrame{Event: ev, Data: nil})
			return
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(payload), &m); err != nil {
			t.Fatalf("bad SSE JSON frame (%s): %v\n%s", ev, err, payload)
		}
		frames = append(frames, sseOutFrame{Event: ev, Data: m})
	}
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		switch {
		case line == "":
			flush()
		case strings.HasPrefix(line, "event:"):
			curEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			v := strings.TrimPrefix(line, "data:")
			v = strings.TrimPrefix(v, " ")
			dataLines = append(dataLines, v)
		}
	}
	flush()
	return frames
}

func encodeResponsesStream(t *testing.T, events []ir.Event) []sseOutFrame {
	t.Helper()
	var buf bytes.Buffer
	err := (responsesCodec{}).EncodeStream(&buf, func() (ir.Event, bool) {
		if len(events) == 0 {
			return ir.Event{}, false
		}
		ev := events[0]
		events = events[1:]
		return ev, true
	})
	if err != nil {
		t.Fatalf("EncodeStream: %v", err)
	}
	return parseSSEOutFrames(t, buf.String())
}

func decodeResponsesSSE(t *testing.T, raw string) []ir.Event {
	t.Helper()
	var out []ir.Event
	err := (responsesCodec{}).DecodeStream(strings.NewReader(raw), func(ev ir.Event) error {
		out = append(out, ev)
		return nil
	})
	if err != nil {
		t.Fatalf("DecodeStream: %v", err)
	}
	return out
}

func sseTypes(frames []sseOutFrame) []string {
	var out []string
	for _, f := range frames {
		if f.Data == nil {
			out = append(out, "[DONE]")
			continue
		}
		out = append(out, strField(f.Data, "type"))
	}
	return out
}

func mustMap(t *testing.T, v any, what string) map[string]any {
	t.Helper()
	m, ok := v.(map[string]any)
	if !ok {
		t.Fatalf("%s: want map[string]any, got %T (%v)", what, v, v)
	}
	return m
}

func mustArr(t *testing.T, v any, what string) []any {
	t.Helper()
	a, ok := v.([]any)
	if !ok {
		t.Fatalf("%s: want []any, got %T (%v)", what, v, v)
	}
	return a
}

func TestResponsesDecodeStream_DedupCreatedInProgress(t *testing.T) {
	raw := strings.Join([]string{
		"event: response.created",
		`data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-test","status":"in_progress","output":[]}}`,
		"",
		"event: response.in_progress",
		`data: {"type":"response.in_progress","response":{"id":"resp_1","model":"gpt-test","status":"in_progress","output":[]}}`,
		"",
		"event: response.output_text.delta",
		`data: {"type":"response.output_text.delta","delta":"hi"}`,
		"",
		"event: response.completed",
		`data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-test","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi"}]}]}}`,
		"",
	}, "\n")

	events := decodeResponsesSSE(t, raw)
	var starts int
	for _, ev := range events {
		if ev.Kind == ir.KStart {
			starts++
		}
	}
	if starts != 1 {
		t.Fatalf("expected exactly 1 KStart from created+in_progress, got %d; events=%+v", starts, events)
	}

	// Feed the decoded event stream back into the encoder and assert no
	// duplicate created/in_progress and contiguous 0-based seq numbers.
	frames := encodeResponsesStream(t, events)
	var createdN, inProgressN int
	for _, f := range frames {
		if f.Data == nil {
			continue
		}
		switch strField(f.Data, "type") {
		case "response.created":
			createdN++
		case "response.in_progress":
			inProgressN++
		}
	}
	if createdN != 1 || inProgressN != 1 {
		t.Fatalf("expected exactly 1 response.created and 1 response.in_progress, got created=%d in_progress=%d; types=%v", createdN, inProgressN, sseTypes(frames))
	}
	assertSeqContiguous(t, frames)
}

func assertSeqContiguous(t *testing.T, frames []sseOutFrame) {
	t.Helper()
	want := 0
	for i, f := range frames {
		if f.Data == nil {
			continue // [DONE]
		}
		got := intField(f.Data, "sequence_number")
		if got != want {
			t.Fatalf("frame %d (%s): sequence_number=%d want %d (contiguous from 0)", i, strField(f.Data, "type"), got, want)
		}
		// event name must match data.type
		typ := strField(f.Data, "type")
		if f.Event != typ {
			t.Fatalf("frame %d: SSE event name %q != data.type %q", i, f.Event, typ)
		}
		want++
	}
}

func TestResponsesEncodeStream_TextLifecycle(t *testing.T) {
	frames := encodeResponsesStream(t, []ir.Event{
		{Kind: ir.KStart, MsgID: "resp_1", Model: "gpt-test"},
		{Kind: ir.KText, Text: "Hel"},
		{Kind: ir.KText, Text: "lo"},
		{Kind: ir.KUsage, Usage: ir.Usage{Input: 3, Output: 5}},
		{Kind: ir.KStop, Stop: "stop"},
	})

	types := sseTypes(frames)
	// Must include full lifecycle in order.
	wantTypes := []string{
		"response.created",
		"response.in_progress",
		"response.output_item.added",
		"response.content_part.added",
		"response.output_text.delta",
		"response.output_text.delta",
		"response.output_text.done",
		"response.content_part.done",
		"response.output_item.done",
		"response.completed",
	}
	if len(types) < len(wantTypes) {
		t.Fatalf("too few frames: got %v want prefix %v", types, wantTypes)
	}
	// Check the key types appear in order (allowing no extras in middle for this simple case).
	if strings.Join(types[:len(wantTypes)], ",") != strings.Join(wantTypes, ",") {
		t.Fatalf("event sequence mismatch:\n got: %v\nwant: %v", types, wantTypes)
	}

	// deltas carry item_id/output_index/content_index
	d1 := frames[4].Data
	d2 := frames[5].Data
	if strField(d1, "delta") != "Hel" || strField(d2, "delta") != "lo" {
		t.Fatalf("delta texts wrong: %v %v", d1["delta"], d2["delta"])
	}
	for i, f := range []sseOutFrame{frames[4], frames[5]} {
		if strField(f.Data, "item_id") == "" {
			t.Fatalf("delta %d missing item_id: %v", i, f.Data)
		}
		if _, ok := f.Data["output_index"]; !ok {
			t.Fatalf("delta %d missing output_index: %v", i, f.Data)
		}
		if _, ok := f.Data["content_index"]; !ok {
			t.Fatalf("delta %d missing content_index: %v", i, f.Data)
		}
	}
	if intField(d1, "output_index") != 0 || intField(d2, "output_index") != 0 {
		t.Fatalf("text output_index should be 0: %v %v", d1["output_index"], d2["output_index"])
	}
	if intField(d1, "content_index") != 0 || intField(d2, "content_index") != 0 {
		t.Fatalf("content_index should be 0: %v %v", d1["content_index"], d2["content_index"])
	}

	// done has full text
	done := frames[6].Data
	if strField(done, "text") != "Hello" {
		t.Fatalf("output_text.done text=%q want Hello", strField(done, "text"))
	}

	// output_item.done has completed message with output_text content
	itemDone := frames[8].Data
	item := mustMap(t, itemDone["item"], "output_item.done.item")
	if strField(item, "type") != "message" || strField(item, "status") != "completed" || strField(item, "role") != "assistant" {
		t.Fatalf("message item wrong: %v", item)
	}
	content := mustArr(t, item["content"], "message.content")
	if len(content) != 1 {
		t.Fatalf("message content len=%d want 1", len(content))
	}
	part0 := mustMap(t, content[0], "content[0]")
	if strField(part0, "type") != "output_text" || strField(part0, "text") != "Hello" {
		t.Fatalf("output_text part wrong: %v", part0)
	}

	// completed.response.output contains the message item with text
	completed := frames[9].Data
	resp := mustMap(t, completed["response"], "completed.response")
	if strField(resp, "status") != "completed" {
		t.Fatalf("completed status=%q", strField(resp, "status"))
	}
	outArr := mustArr(t, resp["output"], "completed.response.output")
	if len(outArr) != 1 {
		t.Fatalf("completed output len=%d want 1: %v", len(outArr), outArr)
	}
	outMsg := mustMap(t, outArr[0], "output[0]")
	if strField(outMsg, "type") != "message" {
		t.Fatalf("completed output[0] type=%q", strField(outMsg, "type"))
	}
	outContent := mustArr(t, outMsg["content"], "output[0].content")
	outText := mustMap(t, outContent[0], "output[0].content[0]")
	if strField(outText, "text") != "Hello" {
		t.Fatalf("completed output text=%q want Hello", strField(outText, "text"))
	}

	assertSeqContiguous(t, frames)
}

func TestResponsesEncodeStream_ReasoningThenText_OutputIndex(t *testing.T) {
	frames := encodeResponsesStream(t, []ir.Event{
		{Kind: ir.KStart, MsgID: "resp_r", Model: "gpt-test"},
		{Kind: ir.KThinkStart, ID: "rs_1"},
		{Kind: ir.KThink, Text: "hmm"},
		{Kind: ir.KText, Text: "ok"},
		{Kind: ir.KStop, Stop: "stop"},
	})

	// Find reasoning done and text added.
	var reasoningDoneIdx, reasoningItemDoneIdx, textAddedIdx int = -1, -1, -1
	for i, f := range frames {
		if f.Data == nil {
			continue
		}
		switch strField(f.Data, "type") {
		case "response.reasoning_summary_text.done":
			reasoningDoneIdx = i
		case "response.output_item.done":
			item := mustMap(t, f.Data["item"], "item")
			if strField(item, "type") == "reasoning" {
				reasoningItemDoneIdx = i
			}
		case "response.output_item.added":
			item := mustMap(t, f.Data["item"], "item")
			if strField(item, "type") == "message" && textAddedIdx == -1 {
				textAddedIdx = i
			}
		}
	}
	if reasoningDoneIdx < 0 || reasoningItemDoneIdx < 0 {
		t.Fatalf("missing reasoning done events: %v", sseTypes(frames))
	}
	if textAddedIdx < 0 {
		t.Fatalf("missing text output_item.added: %v", sseTypes(frames))
	}
	// reasoning must close before text starts
	if !(reasoningDoneIdx < textAddedIdx && reasoningItemDoneIdx < textAddedIdx) {
		t.Fatalf("reasoning should close before text starts: reasoningDone=%d reasoningItemDone=%d textAdded=%d types=%v", reasoningDoneIdx, reasoningItemDoneIdx, textAddedIdx, sseTypes(frames))
	}

	// output_index: reasoning=0, message=1
	for _, f := range frames {
		if f.Data == nil {
			continue
		}
		typ := strField(f.Data, "type")
		switch typ {
		case "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done":
			if intField(f.Data, "output_index") != 0 {
				t.Fatalf("%s output_index=%v want 0", typ, f.Data["output_index"])
			}
		case "response.output_text.delta", "response.output_text.done":
			if intField(f.Data, "output_index") != 1 {
				t.Fatalf("%s output_index=%v want 1", typ, f.Data["output_index"])
			}
		case "response.output_item.added", "response.output_item.done":
			item := mustMap(t, f.Data["item"], "item")
			switch strField(item, "type") {
			case "reasoning":
				if intField(f.Data, "output_index") != 0 {
					t.Fatalf("reasoning item %s output_index=%v want 0", typ, f.Data["output_index"])
				}
			case "message":
				if intField(f.Data, "output_index") != 1 {
					t.Fatalf("message item %s output_index=%v want 1", typ, f.Data["output_index"])
				}
			}
		}
	}

	// completed response.output has both items in order
	var completed map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.completed" {
			completed = f.Data
		}
	}
	if completed == nil {
		t.Fatalf("no response.completed: %v", sseTypes(frames))
	}
	resp := mustMap(t, completed["response"], "completed.response")
	outArr := mustArr(t, resp["output"], "output")
	if len(outArr) != 2 {
		t.Fatalf("output len=%d want 2: %v", len(outArr), outArr)
	}
	first := mustMap(t, outArr[0], "output[0]")
	second := mustMap(t, outArr[1], "output[1]")
	if strField(first, "type") != "reasoning" || strField(second, "type") != "message" {
		t.Fatalf("output order wrong: %s then %s", strField(first, "type"), strField(second, "type"))
	}

	assertSeqContiguous(t, frames)
}

func TestResponsesEncodeStream_ToolCallLifecycle(t *testing.T) {
	frames := encodeResponsesStream(t, []ir.Event{
		{Kind: ir.KStart, MsgID: "resp_t", Model: "gpt-test"},
		{Kind: ir.KToolStart, ID: "call_1", Name: "read"},
		{Kind: ir.KToolArgs, ID: "call_1", Name: "read", Text: `{"path":"a.txt"}`},
		{Kind: ir.KStop, Stop: "tool"},
	})

	types := sseTypes(frames)
	// required sequence pieces in order
	required := []string{
		"response.created",
		"response.in_progress",
		"response.output_item.added",
		"response.function_call_arguments.delta",
		"response.function_call_arguments.done",
		"response.output_item.done",
		"response.completed",
	}
	pos := 0
	for _, want := range required {
		found := false
		for ; pos < len(types); pos++ {
			if types[pos] == want {
				found = true
				pos++
				break
			}
		}
		if !found {
			t.Fatalf("missing %q in order; got %v", want, types)
		}
	}

	// added item: function_call, arguments=="", status in_progress
	var added map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.output_item.added" {
			added = f.Data
			break
		}
	}
	if added == nil {
		t.Fatalf("no output_item.added")
	}
	addedItem := mustMap(t, added["item"], "added.item")
	if strField(addedItem, "type") != "function_call" {
		t.Fatalf("added item type=%q want function_call", strField(addedItem, "type"))
	}
	if strField(addedItem, "arguments") != "" {
		t.Fatalf("added item arguments=%q want empty string", strField(addedItem, "arguments"))
	}
	if strField(addedItem, "status") != "in_progress" {
		t.Fatalf("added item status=%q want in_progress", strField(addedItem, "status"))
	}
	if strField(addedItem, "name") != "read" {
		t.Fatalf("added item name=%q want read", strField(addedItem, "name"))
	}
	if strField(addedItem, "call_id") == "" {
		t.Fatalf("added item call_id missing")
	}
	if strField(addedItem, "id") == "" {
		t.Fatalf("added item id missing")
	}

	// delta has item_id/output_index/delta
	var deltaFrame map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.function_call_arguments.delta" {
			deltaFrame = f.Data
			break
		}
	}
	if deltaFrame == nil {
		t.Fatalf("no function_call_arguments.delta")
	}
	if strField(deltaFrame, "item_id") == "" {
		t.Fatalf("delta missing item_id: %v", deltaFrame)
	}
	if _, ok := deltaFrame["output_index"]; !ok {
		t.Fatalf("delta missing output_index: %v", deltaFrame)
	}
	if strField(deltaFrame, "delta") != `{"path":"a.txt"}` {
		t.Fatalf("delta=%q", strField(deltaFrame, "delta"))
	}

	// arguments.done has full arguments
	var argsDone map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.function_call_arguments.done" {
			argsDone = f.Data
			break
		}
	}
	if argsDone == nil {
		t.Fatalf("no function_call_arguments.done")
	}
	if strField(argsDone, "arguments") != `{"path":"a.txt"}` {
		t.Fatalf("arguments.done arguments=%q", strField(argsDone, "arguments"))
	}
	if strField(argsDone, "item_id") == "" {
		t.Fatalf("arguments.done missing item_id")
	}

	// output_item.done has completed function_call with full args
	var itemDone map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.output_item.done" {
			itemDone = f.Data
			break
		}
	}
	if itemDone == nil {
		t.Fatalf("no output_item.done")
	}
	doneItem := mustMap(t, itemDone["item"], "done.item")
	if strField(doneItem, "type") != "function_call" || strField(doneItem, "status") != "completed" {
		t.Fatalf("done item wrong: %v", doneItem)
	}
	if strField(doneItem, "arguments") != `{"path":"a.txt"}` {
		t.Fatalf("done item arguments=%q", strField(doneItem, "arguments"))
	}
	if strField(doneItem, "name") != "read" {
		t.Fatalf("done item name=%q", strField(doneItem, "name"))
	}

	// completed.response.output contains the function_call
	var completed map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.completed" {
			completed = f.Data
		}
	}
	if completed == nil {
		t.Fatalf("no response.completed")
	}
	resp := mustMap(t, completed["response"], "completed.response")
	outArr := mustArr(t, resp["output"], "output")
	if len(outArr) != 1 {
		t.Fatalf("completed output len=%d want 1: %v", len(outArr), outArr)
	}
	fc := mustMap(t, outArr[0], "output[0]")
	if strField(fc, "type") != "function_call" || strField(fc, "name") != "read" {
		t.Fatalf("completed output[0]=%v", fc)
	}
	if strField(fc, "arguments") != `{"path":"a.txt"}` {
		t.Fatalf("completed output[0].arguments=%q", strField(fc, "arguments"))
	}

	assertSeqContiguous(t, frames)
}

func TestResponsesEncodeStream_ToolCallEmptyArgs_DefaultsToEmptyObject(t *testing.T) {
	frames := encodeResponsesStream(t, []ir.Event{
		{Kind: ir.KStart, MsgID: "resp_t2", Model: "gpt-test"},
		{Kind: ir.KToolStart, ID: "call_2", Name: "list"},
		// no KToolArgs
		{Kind: ir.KStop, Stop: "tool"},
	})
	var argsDone map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.function_call_arguments.done" {
			argsDone = f.Data
		}
	}
	if argsDone == nil {
		t.Fatalf("no function_call_arguments.done: %v", sseTypes(frames))
	}
	if strField(argsDone, "arguments") != "{}" {
		t.Fatalf("arguments.done arguments=%q want {}", strField(argsDone, "arguments"))
	}
	var completed map[string]any
	for _, f := range frames {
		if f.Data != nil && strField(f.Data, "type") == "response.completed" {
			completed = f.Data
		}
	}
	resp := mustMap(t, completed["response"], "completed.response")
	outArr := mustArr(t, resp["output"], "output")
	fc := mustMap(t, outArr[0], "output[0]")
	if strField(fc, "arguments") != "{}" {
		t.Fatalf("completed fc.arguments=%q want {}", strField(fc, "arguments"))
	}
	assertSeqContiguous(t, frames)
}
