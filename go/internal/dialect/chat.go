package dialect

// Chat (OpenAI Chat Completions) dialect codec (direct to/from ir).
//
// TS correspondence: lib/dialect/request.ts (chat→anthropic request,
// reused here for the chat message/tool shapes), response.ts
// (chat↔anthropic response usage/stop), stream.ts (SSE frames),
// cache.ts (usage three-cell accounting). Go side converts chat↔ir
// directly instead of pivoting through chat.
//
// Chat has no hosted-tool face and no custom-tool face: hosted/custom
// declarations and KSearch results are dropped with diagnostics (or, for
// custom calls, carried as verbatim text inside function.arguments).

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"agentfacade/internal/ir"
)

type chatCodec struct{}

func (chatCodec) Dialect() Dialect { return DialectChat }

var chatKnownTop = map[string]bool{
	"model": true, "messages": true, "tools": true, "tool_choice": true,
	"max_tokens": true, "max_completion_tokens": true, "temperature": true,
	"top_p": true, "stop": true, "stream": true, "stream_options": true,
	"reasoning_effort": true, "reasoning": true, "thinking": true,
	"effort": true, "presence_penalty": true, "frequency_penalty": true,
	"seed": true, "user": true, "n": true, "logprobs": true,
	"top_logprobs": true, "response_format": true, "parallel_tool_calls": true,
	"functions": true, "function_call": true, "metadata": true,
}

func (c chatCodec) DecodeRequest(body []byte) (*ir.Request, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	req := &ir.Request{Model: strField(m, "model"), SourceFormat: "chat"}
	var diags []ir.ConversionDiagnostic
	for _, mv := range arrField(m, "messages") {
		mm, ok := mv.(map[string]any)
		if !ok {
			continue
		}
		msg, msgDiags := decodeChatMessage(mm, req)
		diags = append(diags, msgDiags...)
		req.Messages = append(req.Messages, msg)
	}
	if len(req.Messages) > 0 {
		var sys []string
		var rest []ir.Message
		for _, msg := range req.Messages {
			if msg.Role == "system" || msg.Role == "developer" {
				for _, p := range msg.Parts {
					if p.Kind == ir.Text {
						sys = append(sys, p.Text)
					}
				}
				continue
			}
			rest = append(rest, msg)
		}
		if len(sys) > 0 {
			req.System = strings.Join(sys, "\n\n")
			req.Messages = rest
		}
	}
	req.Tools = decodeChatTools(m, &diags)
	req.ToolChoice = decodeChatToolChoice(m["tool_choice"])
	if p := boolPtrField(m, "parallel_tool_calls"); p != nil {
		req.ToolChoice.Parallel = p
	}
	if fcv := m["function_call"]; fcv != nil {
		if fc := decodeChatToolChoice(fcv); fc.Name != "" || fc.Mode != "" {
			req.ToolChoice = fc
		}
	}
	if n := intField(m, "max_completion_tokens"); n != 0 {
		req.MaxTokens = n
	} else if n := intField(m, "max_tokens"); n != 0 {
		req.MaxTokens = n
	}
	req.Temp = floatPtrField(m, "temperature")
	req.TopP = floatPtrField(m, "top_p")
	req.Stop = decodeStop(m["stop"])
	req.Stream = boolField(m, "stream")
	decodeReasoningFace(m, req)
	fixSchemaBytes(body, req, "parameters")
	collectUnknownRaw(req, m, "chat.", chatKnownTop)
	return req, diags, nil
}

func decodeChatMessage(mm map[string]any, req *ir.Request) (ir.Message, []ir.ConversionDiagnostic) {
	role := strField(mm, "role")
	if role == "" {
		role = "user"
	}
	var diags []ir.ConversionDiagnostic
	var parts []ir.Part
	// tool role + tool_calls on assistant
	if tcArr, ok := mm["tool_calls"].([]any); ok {
		for _, tv := range tcArr {
			tm, ok := tv.(map[string]any)
			if !ok {
				continue
			}
			fn := mapField(tm, "function")
			name := ""
			args := ""
			if fn != nil {
				name = strField(fn, "name")
				args = argumentsText(fn["arguments"])
			}
			if typ := strField(tm, "type"); typ == "custom" {
				cp := mapField(tm, "custom")
				input := ""
				if cp != nil {
					input = strField(cp, "input")
				}
				parts = append(parts, ir.Part{Kind: ir.ToolCall, ID: strField(tm, "id"), Name: name, Text: input})
				continue
			}
			parts = append(parts, ir.Part{Kind: ir.ToolCall, ID: strField(tm, "id"), Name: name,
				Args: json.RawMessage(args)})
		}
	}
	if fc, ok := mm["function_call"].(map[string]any); ok {
		parts = append(parts, ir.Part{Kind: ir.ToolCall, Name: strField(fc, "name"),
			Args: json.RawMessage(argumentsText(fc["arguments"]))})
	}
	if rc, ok := mm["reasoning_content"].(string); ok && rc != "" {
		parts = append(parts, ir.Part{Kind: ir.Thinking, Text: rc})
	}
	if v := mm["content"]; v != nil {
		parts = append(parts, decodeChatContent(v, &diags)...)
	}
	if role == "tool" {
		text := ""
		for _, p := range parts {
			if p.Kind == ir.Text {
				text = p.Text
			}
		}
		callID := strField(mm, "tool_call_id")
		if callID == "" {
			callID = strField(mm, "name")
		}
		var images []ir.Part
		var rest []ir.Part
		for _, p := range parts {
			if p.Kind == ir.Image {
				images = append(images, p)
			} else if p.Kind != ir.Text {
				rest = append(rest, p)
			}
		}
		result := ir.Part{Kind: ir.ToolResult, CallID: callID, Text: text,
			IsError: isChatToolErrorText(text), Images: images}
		_ = rest
		return ir.Message{Role: "tool", Parts: []ir.Part{result}}, diags
	}
	if len(parts) == 0 && role == "system" {
		parts = nil
	}
	return ir.Message{Role: role, Parts: parts}, diags
}

func isChatToolErrorText(text string) bool {
	low := strings.ToLower(text)
	return strings.Contains(low, `"error"`) || strings.HasPrefix(strings.TrimSpace(low), "error")
}

func decodeChatContent(v any, diags *[]ir.ConversionDiagnostic) []ir.Part {
	if v == nil {
		return nil
	}
	if s, ok := v.(string); ok {
		if s == "" {
			return nil
		}
		return []ir.Part{{Kind: ir.Text, Text: s}}
	}
	arr, ok := v.([]any)
	if !ok {
		if m, ok := v.(map[string]any); ok {
			if t := strField(m, "text"); t != "" {
				return []ir.Part{{Kind: ir.Text, Text: t}}
			}
		}
		return nil
	}
	var out []ir.Part
	for _, cv := range arr {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(cm, "type")
		switch typ {
		case "text", "input_text", "output_text":
			out = append(out, ir.Part{Kind: ir.Text, Text: strField(cm, "text")})
		case "image_url":
			p := ir.Part{Kind: ir.Image}
			if iu := mapField(cm, "image_url"); iu != nil {
				p.URL = strField(iu, "url")
				p.Detail = strField(iu, "detail")
			}
			out = append(out, p)
		case "input_audio":
			ia := mapField(cm, "input_audio")
			p := ir.Part{Kind: ir.File}
			if ia != nil {
				p.Data = strField(ia, "data")
				if f := strField(ia, "format"); f != "" {
					p.MediaType = "audio/" + f
				}
			}
			out = append(out, p)
		case "file":
			f := mapField(cm, "file")
			p := ir.Part{Kind: ir.File}
			if f != nil {
				p.URL = strField(f, "file_url")
				if p.URL == "" {
					p.URL = strField(f, "url")
				}
				p.Data = strField(f, "file_data")
			}
			out = append(out, p)
		case "refusal":
			out = append(out, ir.Part{Kind: ir.Text, Text: strField(cm, "refusal")})
		default:
			addDiag(diags, presDiag("unknown_content_part", "content."+typ,
				fmt.Sprintf("unknown chat content part %q carried opaquely in ESI", typ), "chat", "chat"))
			out = append(out, ir.Part{Kind: ir.Text, ESI: rawValue(cm)})
		}
	}
	return out
}

func decodeChatTools(m map[string]any, diags *[]ir.ConversionDiagnostic) []ir.Tool {
	var out []ir.Tool
	for _, tv := range arrField(m, "tools") {
		tm, ok := tv.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(tm, "type")
		fn := mapField(tm, "function")
		if typ == "custom" || fn == nil && strField(tm, "name") != "" {
			custom := &ir.CustomTool{}
			if cp := mapField(tm, "custom"); cp != nil {
				if f := mapField(cp, "format"); f != nil {
					custom.Syntax = strField(f, "syntax")
					custom.Definition = strField(f, "definition")
				}
			}
			name := strField(tm, "name")
			if cp := mapField(tm, "custom"); cp != nil && name == "" {
				name = strField(cp, "name")
			}
			out = append(out, ir.Tool{Name: name, Custom: custom})
			continue
		}
		if fn == nil {
			// hosted declarations have no chat wire form; a chat tool
			// entry without a function body is dropped with a diagnostic.
			addDiag(diags, lossyDiag("unsupported_tool_declaration", "tools."+typ,
				fmt.Sprintf("chat tool type %q has no function body; declaration dropped", typ), "chat", "chat"))
			continue
		}
		t := ir.Tool{Name: strField(fn, "name"), Description: strField(fn, "description"),
			Schema: rawField(fn, "parameters"), Strict: boolField(fn, "strict")}
		out = append(out, t)
	}
	// legacy functions[]
	for _, fv := range arrField(m, "functions") {
		fm, ok := fv.(map[string]any)
		if !ok {
			continue
		}
		out = append(out, ir.Tool{Name: strField(fm, "name"), Description: strField(fm, "description"),
			Schema: rawField(fm, "parameters"), Strict: boolField(fm, "strict")})
	}
	return out
}

func decodeChatToolChoice(v any) ir.ToolChoice {
	if v == nil {
		return ir.ToolChoice{}
	}
	if s, ok := v.(string); ok {
		switch s {
		case "auto", "none", "required":
			return ir.ToolChoice{Mode: s}
		case "":
			return ir.ToolChoice{}
		default:
			return ir.ToolChoice{Name: s}
		}
	}
	if mm, ok := v.(map[string]any); ok {
		if fn := mapField(mm, "function"); fn != nil {
			if n := strField(fn, "name"); n != "" {
				return ir.ToolChoice{Name: n}
			}
		}
		if n := strField(mm, "name"); n != "" {
			return ir.ToolChoice{Name: n}
		}
		if t := strField(mm, "type"); t != "" {
			return ir.ToolChoice{Mode: t}
		}
	}
	return ir.ToolChoice{}
}

func encodeChatToolChoice(tc ir.ToolChoice) any {
	if tc.Name != "" {
		return map[string]any{"type": "function", "function": map[string]any{"name": tc.Name}}
	}
	if tc.Mode != "" {
		return tc.Mode
	}
	return nil
}

// ---------- chat request encode ----------

func (c chatCodec) EncodeRequest(req *ir.Request) ([]byte, []ir.ConversionDiagnostic, error) {
	if req == nil {
		return nil, nil, fmt.Errorf("dialect: nil request")
	}
	var diags []ir.ConversionDiagnostic
	out := map[string]any{}
	if req.Model != "" {
		out["model"] = req.Model
	}
	var messages []any
	if req.System != "" {
		messages = append(messages, map[string]any{"role": "system", "content": req.System})
	}
	for mi, m := range req.Messages {
		enc, d := encodeChatMessage(m, req, mi)
		diags = append(diags, d...)
		messages = append(messages, enc...)
	}
	if messages != nil {
		out["messages"] = messages
	}
	if tools := encodeChatTools(req, &diags); tools != nil {
		out["tools"] = tools
	}
	if req.MaxTokens != 0 {
		out["max_tokens"] = req.MaxTokens
	}
	if req.Temp != nil {
		out["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		out["stop"] = req.Stop
	}
	if req.Stream {
		out["stream"] = true
	}
	if req.Effort != "" {
		if req.Effort == "none" || req.ThinkOff {
			out["thinking"] = map[string]any{"type": "disabled"}
		} else {
			out["reasoning_effort"] = req.Effort
		}
	} else if req.ThinkOff {
		out["thinking"] = map[string]any{"type": "disabled"}
	} else if req.Thinking {
		out["reasoning_effort"] = "medium"
	}
	if tc := encodeChatToolChoice(req.ToolChoice); tc != nil {
		out["tool_choice"] = tc
	}
	if req.ToolChoice.Parallel != nil {
		out["parallel_tool_calls"] = *req.ToolChoice.Parallel
	}
	mergeRawInto(out, req, "chat", &diags)
	body, err := marshalBody(out)
	return body, diags, err
}

func encodeChatTools(req *ir.Request, diags *[]ir.ConversionDiagnostic) []any {
	var out []any
	for _, t := range flattenTools(req.Tools) {
		if t.Hosted != "" {
			addDiag(diags, lossyDiag("unsupported_hosted_tool", "tools."+t.Hosted,
				fmt.Sprintf("hosted tool %s has no chat counterpart; dropped", t.Hosted), req.SourceFormat, "chat"))
			for _, k := range sortedKeys(hostedOptsMap(t)) {
				addDiag(diags, lossyDiag("hosted_opt_unrepresentable", "tools."+t.Hosted+"."+k,
					fmt.Sprintf("hosted tool %s option %q has no chat counterpart; dropped", t.Hosted, k), req.SourceFormat, "chat"))
			}
			continue
		}
		if t.Custom != nil {
			// Chat has no custom face: surface it as a function tool
			// whose description carries the grammar, plus a diagnostic.
			addDiag(diags, lossyDiag("custom_tool_unrepresentable", "tools."+t.Name,
				fmt.Sprintf("custom tool %q has no chat counterpart; declared as function with grammar in description", t.Name), req.SourceFormat, "chat"))
			desc := t.Description
			grammar := ""
			if t.Custom.Definition != "" {
				grammar = fmt.Sprintf("\n\nGrammar (%s):\n%s", t.Custom.Syntax, t.Custom.Definition)
			}
			fn := map[string]any{"name": t.Name, "description": desc + grammar}
			if t.Custom.Syntax != "" || t.Custom.Definition != "" {
				// keep the word "grammar" observable in the declaration
				fn["description"] = desc + grammar
			}
			out = append(out, map[string]any{"type": "function", "function": fn})
			continue
		}
		fn := map[string]any{"name": toolFlatName(t)}
		if t.Description != "" {
			fn["description"] = t.Description
		}
		if t.Schema != nil {
			var sv any
			if err := json.Unmarshal(t.Schema, &sv); err == nil {
				fn["parameters"] = sv
			} else {
				fn["parameters"] = t.Schema
			}
		}
		if t.Strict {
			fn["strict"] = true
		}
		if t.Deferred {
			addDiag(diags, lossyDiag("defer_loading_unrepresentable", "tools."+t.Name+".defer_loading",
				fmt.Sprintf("tool %q defer_loading has no chat counterpart; marker dropped (tool kept)", t.Name), req.SourceFormat, "chat"))
		}
		out = append(out, map[string]any{"type": "function", "function": fn})
	}
	return out
}

func encodeChatMessage(m ir.Message, req *ir.Request, mi int) ([]any, []ir.ConversionDiagnostic) {
	var diags []ir.ConversionDiagnostic
	role := m.Role
	if role == "" {
		role = "user"
	}
	path := fmt.Sprintf("messages[%d]", mi)
	// Group consecutive ToolResult parts into tool messages; tool calls
	// become assistant tool_calls.
	var out []any
	var toolCalls []any
	text := ""
	hasText := false
	var contentParts []any
	var reasoning strings.Builder
	flush := func() {
		if len(toolCalls) == 0 && !hasText && len(contentParts) == 0 && reasoning.Len() == 0 {
			return
		}
		msg := map[string]any{"role": "assistant"}
		if reasoning.Len() > 0 {
			msg["reasoning_content"] = reasoning.String()
			reasoning.Reset()
		}
		if len(toolCalls) > 0 {
			msg["tool_calls"] = toolCalls
			toolCalls = nil
		}
		if len(contentParts) > 0 {
			msg["content"] = contentParts
			contentParts = nil
		} else if hasText {
			msg["content"] = text
		}
		hasText = false
		text = ""
		out = append(out, msg)
	}
	for _, p := range m.Parts {
		switch p.Kind {
		case ir.Text:
			buildChatText(&text, &hasText, &contentParts, p.Text)
		case ir.Image:
			contentParts = append(contentParts, encodeChatContentPart(p))
			hasText = true
		case ir.File:
			contentParts = append(contentParts, encodeChatContentPart(p))
			hasText = true
		case ir.Thinking:
			if len(p.Sealed) > 0 {
				addDiag(&diags, lossyDiag("sealed_cell_dropped_cross_dialect", path+".sealed",
					fmt.Sprintf("sealed cell signed by %q has no chat counterpart; dropped", p.SealedBy), req.SourceFormat, "chat"))
			}
			if p.Signature != "" {
				addDiag(&diags, lossyDiag("signature_dropped_cross_dialect", path+".signature",
					fmt.Sprintf("signature signed by %q has no chat counterpart; dropped", p.SignedBy), req.SourceFormat, "chat"))
			}
			if p.Text != "" {
				reasoning.WriteString(p.Text)
			}
		case ir.ToolCall:
			name := encodeToolName(p.Name, req.Tools)
			var args string
			if isCustomTool(p.Name, req.Tools) {
				args = p.Text
			} else if p.Text != "" && len(p.Args) == 0 {
				args = p.Text
			} else {
				args = argsString(p.Args, "")
			}
			toolCalls = append(toolCalls, map[string]any{"id": p.ID, "type": "function",
				"function": map[string]any{"name": name, "arguments": args}})
		case ir.ToolResult:
			flush()
			if len(p.Loads) > 0 || p.Name == "tool_search" {
				addDiag(&diags, lossyDiag("tool_search_unrepresentable", path+".tool_search",
					"tool_search result has no chat counterpart; dropped", req.SourceFormat, "chat"))
				continue
			}
			tm := map[string]any{"role": "tool", "tool_call_id": p.CallID, "content": p.Text}
			if p.IsError {
				tm["content"] = p.Text
			}
			out = append(out, tm)
			for _, img := range p.Images {
				contentParts = append(contentParts, encodeChatContentPart(img))
				hasText = true
			}
		case ir.WebSearch:
			addDiag(&diags, lossyDiag("web_search_call_unrepresentable", path+".web_search",
				fmt.Sprintf("web search (query %q) has no chat counterpart; dropped", p.Text), req.SourceFormat, "chat"))
		case ir.Advice:
			addDiag(&diags, lossyDiag("advisor_unrepresentable", path+".advisor",
				"advisor call has no chat counterpart; dropped", req.SourceFormat, "chat"))
		case ir.CodeExec:
			addDiag(&diags, lossyDiag("code_execution_unrepresentable", path+".code_execution",
				"code execution cell has no chat counterpart; dropped", req.SourceFormat, "chat"))
		default:
			if len(p.ESI) > 0 {
				addDiag(&diags, presDiag("part_unrepresentable", path,
					fmt.Sprintf("part kind %q carried only in ESI; dropped for chat", p.Kind), req.SourceFormat, "chat"))
				continue
			}
			addDiag(&diags, presDiag("part_unrepresentable", path,
				fmt.Sprintf("part kind %q has no chat counterpart; dropped", p.Kind), req.SourceFormat, "chat"))
		}
	}
	if role == "tool" && len(out) == 0 {
		// bare tool message with no result cells: emit empty tool turn
		out = append(out, map[string]any{"role": "tool", "content": ""})
		return out, diags
	}
	flush()
	if role != "assistant" {
		for _, o := range out {
			if om, ok := o.(map[string]any); ok {
				om["role"] = role
			}
		}
		if len(out) == 0 {
			out = append(out, map[string]any{"role": role, "content": ""})
		}
	}
	return out, diags
}

func buildChatText(text *string, hasText *bool, contentParts *[]any, s string) {
	if s == "" {
		return
	}
	if len(*contentParts) > 0 {
		*contentParts = append(*contentParts, map[string]any{"type": "text", "text": s})
		*hasText = true
		return
	}
	*text += s
	*hasText = true
}

func encodeChatContentPart(p ir.Part) any {
	switch p.Kind {
	case ir.Image:
		url := p.URL
		if url == "" && p.Data != "" {
			url = "data:" + mediaOr(p.MediaType, "image/png") + ";base64," + p.Data
		}
		iu := map[string]any{"url": url}
		if p.Detail != "" {
			iu["detail"] = p.Detail
		}
		return map[string]any{"type": "image_url", "image_url": iu}
	case ir.File:
		f := map[string]any{}
		if p.URL != "" {
			f["file_url"] = p.URL
		}
		if p.Data != "" {
			f["file_data"] = p.Data
		}
		return map[string]any{"type": "file", "file": f}
	default:
		return map[string]any{"type": "text", "text": p.Text}
	}
}

// ---------- chat response decode ----------

func (c chatCodec) DecodeResponse(body []byte) ([]ir.Event, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	var diags []ir.ConversionDiagnostic
	events := []ir.Event{{Kind: ir.KStart, MsgID: strField(m, "id"), Model: strField(m, "model")}}
	choices := arrField(m, "choices")
	finish := ""
	for _, cv := range choices {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		finish = strField(cm, "finish_reason")
		msg := mapField(cm, "message")
		if msg == nil {
			continue
		}
		if rc := strField(msg, "reasoning_content"); rc != "" {
			events = append(events, ir.Event{Kind: ir.KThink, Text: rc})
		}
		if rc := strField(msg, "reasoning"); rc != "" {
			events = append(events, ir.Event{Kind: ir.KThink, Text: rc})
		}
		for _, p := range decodeChatContentMsg(msg["content"], &diags) {
			if p.Kind == ir.Text {
				events = append(events, ir.Event{Kind: ir.KText, Text: p.Text})
			}
		}
		for _, tv := range arrField(msg, "tool_calls") {
			tm, ok := tv.(map[string]any)
			if !ok {
				continue
			}
			id := strField(tm, "id")
			name := ""
			args := ""
			if fn := mapField(tm, "function"); fn != nil {
				name = strField(fn, "name")
				args = argumentsText(fn["arguments"])
			}
			if strField(tm, "type") == "custom" {
				if cp := mapField(tm, "custom"); cp != nil {
					args = strField(cp, "input")
				}
			}
			events = append(events, ir.Event{Kind: ir.KToolStart, ID: id, Name: name})
			if args != "" {
				events = append(events, ir.Event{Kind: ir.KToolArgs, ID: id, Name: name, Text: args})
			}
		}
	}
	events = append(events, ir.Event{Kind: ir.KStop, Stop: normalizeChatFinish(finish)})
	if u, ok := m["usage"].(map[string]any); ok {
		events = append(events, ir.Event{Kind: ir.KUsage, Usage: decodeChatUsage(u)})
	}
	return events, diags, nil
}

func decodeChatContentMsg(v any, diags *[]ir.ConversionDiagnostic) []ir.Part {
	return decodeChatContent(v, diags)
}

func normalizeChatFinish(f string) string {
	switch f {
	case "tool_calls":
		return "tool"
	case "content_filter":
		return "filter"
	case "length":
		return "length"
	case "stop", "":
		return "stop"
	default:
		return f
	}
}

func chatFinishOf(stop string) string {
	switch stop {
	case "tool":
		return "tool_calls"
	case "filter":
		return "content_filter"
	case "length":
		return "length"
	default:
		return "stop"
	}
}

func decodeChatUsage(u map[string]any) ir.Usage {
	usage := ir.Usage{Input: intField(u, "prompt_tokens"), Output: intField(u, "completion_tokens")}
	// cache.ts: cached is a subset of prompt; take first non-zero of the
	// three spellings.
	for _, v := range []int{
		intField(mapField(u, "prompt_tokens_details"), "cached_tokens"),
		intField(u, "prompt_cache_hit_tokens"),
		intField(u, "cache_read_input_tokens"),
	} {
		if v > 0 {
			usage.CacheRead = v
			break
		}
	}
	usage.CacheWrite = intField(u, "cache_creation_input_tokens")
	if d := mapField(u, "completion_tokens_details"); d != nil {
		usage.Reasoning = intField(d, "reasoning_tokens")
	}
	if usage.Reasoning == 0 {
		if d := mapField(u, "prompt_tokens_details"); d != nil {
			usage.Reasoning = intField(d, "reasoning_tokens")
		}
	}
	return usage
}

func encodeChatUsage(u ir.Usage) map[string]any {
	out := map[string]any{
		"prompt_tokens":     u.Input,
		"completion_tokens": u.Output,
		"total_tokens":      u.Input + u.Output,
	}
	if u.CacheRead != 0 {
		out["prompt_tokens_details"] = map[string]any{"cached_tokens": u.CacheRead}
		out["prompt_cache_hit_tokens"] = u.CacheRead
	}
	if u.CacheWrite != 0 {
		out["cache_creation_input_tokens"] = u.CacheWrite
	}
	if u.Reasoning != 0 {
		out["completion_tokens_details"] = map[string]any{"reasoning_tokens": u.Reasoning}
	}
	return out
}

// ---------- chat response encode ----------

func (c chatCodec) EncodeResponse(events []ir.Event) ([]byte, []ir.ConversionDiagnostic, error) {
	var diags []ir.ConversionDiagnostic
	msgID, model := "", ""
	var content strings.Builder
	var reasoning strings.Builder
	var toolCalls []any
	var pending *struct {
		id, name string
		args     string
	}
	flushTool := func() {
		if pending == nil {
			return
		}
		toolCalls = append(toolCalls, map[string]any{"id": pending.id, "type": "function",
			"function": map[string]any{"name": pending.name, "arguments": pending.args}})
		pending = nil
	}
	stop := "stop"
	var usage *ir.Usage
	for _, ev := range events {
		switch ev.Kind {
		case ir.KStart:
			msgID, model = ev.MsgID, ev.Model
		case ir.KText:
			flushTool()
			content.WriteString(ev.Text)
		case ir.KThink:
			reasoning.WriteString(ev.Text)
		case ir.KSig:
			if ev.Text != "" {
				addDiag(&diags, lossyDiag("signature_dropped_cross_dialect", "output.signature",
					fmt.Sprintf("signature from %q has no chat counterpart; dropped", ev.Name), "", "chat"))
			}
		case ir.KSealed:
			addDiag(&diags, lossyDiag("sealed_cell_dropped_cross_dialect", "output.sealed",
				fmt.Sprintf("sealed cell signed by %q has no chat counterpart; dropped", ev.Name), "", "chat"))
		case ir.KToolStart:
			flushTool()
			pending = &struct {
				id, name string
				args     string
			}{id: ev.ID, name: ev.Name, args: ev.Text}
		case ir.KToolArgs:
			if pending == nil {
				pending = &struct {
					id, name string
					args     string
				}{id: ev.ID, name: ev.Name}
			}
			pending.args += ev.Text
		case ir.KSearch:
			flushTool()
			addDiag(&diags, lossyDiag("web_search_call_unrepresentable", "output.web_search",
				fmt.Sprintf("web search result (query %q) has no chat counterpart; dropped", ev.Text), "", "chat"))
		case ir.KAdvice:
			flushTool()
			addDiag(&diags, lossyDiag("advisor_unrepresentable", "output.advisor",
				"advisor call has no chat counterpart; dropped", "", "chat"))
		case ir.KStop:
			stop = ev.Stop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			flushTool()
			content.WriteString(ev.Text)
		case ir.KAlive, ir.KThinkStart:
		}
	}
	flushTool()
	hasTool := len(toolCalls) > 0
	msg := map[string]any{"role": "assistant", "content": content.String()}
	if reasoning.Len() > 0 {
		msg["reasoning_content"] = reasoning.String()
	}
	if hasTool {
		msg["tool_calls"] = toolCalls
	}
	finish := chatFinishOf(stop)
	if hasTool {
		finish = "tool_calls"
	}
	out := map[string]any{
		"id": msgID, "object": "chat.completion", "model": model,
		"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": finish}},
	}
	if usage != nil {
		out["usage"] = encodeChatUsage(*usage)
	}
	body, err := marshalBody(out)
	return body, diags, err
}

// ---------- chat stream decode ----------

func (c chatCodec) DecodeStream(r io.Reader, sink func(ir.Event) error) error {
	started := false
	usageSent := false
	stopped := false
	var pendingTool *struct {
		id, name string
	}
	return scanSSE(r, func(_ string, data []byte) error {
		payload := strings.TrimSpace(string(data))
		if payload == "" || payload == "[DONE]" {
			return nil
		}
		m, err := parseObj(data)
		if err != nil {
			return nil
		}
		var emit []ir.Event
		if !started {
			emit = append(emit, ir.Event{Kind: ir.KStart, MsgID: strField(m, "id"), Model: strField(m, "model")})
			started = true
		}
		for _, cv := range arrField(m, "choices") {
			cm, ok := cv.(map[string]any)
			if !ok {
				continue
			}
			delta := mapField(cm, "delta")
			if delta == nil {
				delta = mapField(cm, "message")
			}
			if delta != nil {
				if rc := strField(delta, "reasoning_content"); rc != "" {
					emit = append(emit, ir.Event{Kind: ir.KThink, Text: rc})
				}
				if ctext := strField(delta, "content"); ctext != "" {
					emit = append(emit, ir.Event{Kind: ir.KText, Text: ctext})
				}
				for _, tv := range arrField(delta, "tool_calls") {
					tm, ok := tv.(map[string]any)
					if !ok {
						continue
					}
					id := strField(tm, "id")
					name := ""
					args := ""
					if fn := mapField(tm, "function"); fn != nil {
						name = strField(fn, "name")
						args = argumentsText(fn["arguments"])
						if name == "" && pendingTool != nil {
							name = pendingTool.name
						}
					}
					if id != "" || name != "" {
						if pendingTool == nil || pendingTool.id != id {
							emit = append(emit, ir.Event{Kind: ir.KToolStart, ID: id, Name: name})
							pendingTool = &struct{ id, name string }{id: id, name: name}
						}
					}
					if args != "" {
						emit = append(emit, ir.Event{Kind: ir.KToolArgs, ID: id, Name: name, Text: args})
					}
				}
			}
			if fr := strField(cm, "finish_reason"); fr != "" && !stopped {
				emit = append(emit, ir.Event{Kind: ir.KStop, Stop: normalizeChatFinish(fr)})
				stopped = true
			}
		}
		if u, ok := m["usage"].(map[string]any); ok && !usageSent && len(u) > 0 {
			// Only a real usage object counts; empty {} is not a report.
			if hasField(u, "prompt_tokens") || hasField(u, "input_tokens") || hasField(u, "total_tokens") {
				emit = append(emit, ir.Event{Kind: ir.KUsage, Usage: decodeChatUsage(u)})
				usageSent = true
			}
		}
		for _, e := range emit {
			if err := sink(e); err != nil {
				return err
			}
		}
		return nil
	})
}

// ---------- chat stream encode ----------

func (c chatCodec) EncodeStream(w io.Writer, next func() (ir.Event, bool)) error {
	src := &evSource{next: next}
	var msgID, model string
	started := false
	sendChunk := func(delta map[string]any, finish any) error {
		chunk := map[string]any{
			"id": msgID, "object": "chat.completion.chunk", "model": model,
			"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}},
		}
		b, err := marshalBody(chunk)
		if err != nil {
			return err
		}
		return writeSSEData(w, b)
	}
	var usage *ir.Usage
	stop := "stop"
	toolIndex := 0
	pendingToolID, pendingToolName := "", ""
	toolStarted := false
	for {
		ev, ok := src.get()
		if !ok {
			break
		}
		switch ev.Kind {
		case ir.KStart:
			msgID, model = ev.MsgID, ev.Model
			started = true
			if err := sendChunk(map[string]any{"role": "assistant", "content": ""}, nil); err != nil {
				return err
			}
		case ir.KText:
			text := src.mergedText(ev)
			if !started {
				started = true
			}
			if err := sendChunk(map[string]any{"content": text}, nil); err != nil {
				return err
			}
		case ir.KThink:
			text := src.mergedText(ev)
			if err := sendChunk(map[string]any{"reasoning_content": text}, nil); err != nil {
				return err
			}
		case ir.KToolStart:
			args := ev.Text
			if p, ok := src.peek(); ok && p.Kind == ir.KToolArgs {
				src.get()
				args += p.Text
				for {
					p2, ok2 := src.peek()
					if !ok2 || p2.Kind != ir.KToolArgs {
						break
					}
					src.get()
					args += p2.Text
				}
			}
			pendingToolID, pendingToolName = ev.ID, ev.Name
			toolStarted = true
			tc := map[string]any{"index": toolIndex, "id": ev.ID, "type": "function",
				"function": map[string]any{"name": ev.Name, "arguments": args}}
			toolIndex++
			if err := sendChunk(map[string]any{"tool_calls": []any{tc}}, nil); err != nil {
				return err
			}
		case ir.KToolArgs:
			text := src.mergedText(ev)
			if !toolStarted {
				pendingToolID, pendingToolName = ev.ID, ev.Name
				toolStarted = true
				tc := map[string]any{"index": toolIndex, "id": ev.ID, "type": "function",
					"function": map[string]any{"name": ev.Name, "arguments": text}}
				toolIndex++
				if err := sendChunk(map[string]any{"tool_calls": []any{tc}}, nil); err != nil {
					return err
				}
			} else {
				tc := map[string]any{"index": toolIndex - 1, "id": pendingToolID, "type": "function",
					"function": map[string]any{"name": pendingToolName, "arguments": text}}
				if err := sendChunk(map[string]any{"tool_calls": []any{tc}}, nil); err != nil {
					return err
				}
			}
		case ir.KSearch, ir.KAdvice, ir.KSig, ir.KSealed:
			// no chat frame; EncodeStream has no diagnostic channel, so
			// the cell is dropped (EncodeResponse reports it). Stream
			// callers that need diagnostics use EncodeResponse.
			continue
		case ir.KStop:
			stop = ev.Stop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			if err := sendChunk(map[string]any{"content": ev.Text}, nil); err != nil {
				return err
			}
		case ir.KThinkStart:
			if err := sendChunk(map[string]any{"reasoning_content": ""}, nil); err != nil {
				return err
			}
		case ir.KAlive:
		}
	}
	finish := chatFinishOf(stop)
	if toolStarted {
		finish = "tool_calls"
	}
	final := map[string]any{
		"id": msgID, "object": "chat.completion.chunk", "model": model,
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": finish}},
	}
	if usage != nil {
		final["usage"] = encodeChatUsage(*usage)
	}
	b, err := marshalBody(final)
	if err != nil {
		return err
	}
	if err := writeSSEData(w, b); err != nil {
		return err
	}
	_, err = w.Write([]byte("data: [DONE]\n\n"))
	return err
}
