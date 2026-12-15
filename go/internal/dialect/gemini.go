package dialect

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"agentfacade/internal/ir"
)

// Gemini thought-signature fidelity cells. In the Gemini wire shape the
// signature rides on the functionCall part as thoughtSignature (REST JSON
// spelling); thought_signature is the snake_case spelling of the same
// field. In ir it lands in Part.Signature with Part.SignedBy set to
// SignatureDialectGemini. The discipline: a missing signature is never
// forged (encoding a signature-less tool call omits the field), and a
// Gemini signature is never emitted into another dialect's wire shape.
const (
	// ThoughtSignature is the REST JSON field name on a Gemini functionCall part.
	ThoughtSignature = "thoughtSignature"
	// ThoughtSignatureSnake is the snake_case spelling of the same field.
	ThoughtSignatureSnake = "thought_signature"
	// SignatureDialectGemini is the signing-dialect name carried by
	// Part.SignedBy (and Event Name on KSig) for Gemini-signed cells.
	SignatureDialectGemini = "gemini"
	// HostedGoogleSearch is the normalized Tool.Hosted type name for a
	// Gemini googleSearch grounding declaration; its citationMetadata
	// results land in ir hits.
	HostedGoogleSearch = "google_search"
)

// Gemini (generateContent) dialect codec (direct to/from ir).
// TS has no Gemini dialect; shapes follow the REST API surface:
// contents[]/{role,parts[]}, tools[].functionDeclarations[],
// tools[].googleSearch, generationConfig, usageMetadata,
// candidates[].finishReason.

type geminiCodec struct{}

func (geminiCodec) Dialect() Dialect { return DialectGemini }

var geminiKnownTop = map[string]bool{
	"contents": true, "tools": true, "generationConfig": true,
	"systemInstruction": true, "safetySettings": true, "toolConfig": true,
	"cachedContent": true, "model": true,
}

func (c geminiCodec) DecodeRequest(body []byte) (*ir.Request, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	req := &ir.Request{Model: geminiModelOf(m["model"]), SourceFormat: "gemini"}
	var diags []ir.ConversionDiagnostic
	if si, ok := m["systemInstruction"].(map[string]any); ok {
		req.System = geminiPartsText(arrField(si, "parts"))
	}
	for _, cv := range arrField(m, "contents") {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		req.Messages = append(req.Messages, decodeGeminiContent(cm, &diags))
	}
	req.Tools = decodeGeminiTools(arrField(m, "tools"), &diags)
	for _, t := range req.Tools {
		if t.Hosted == HostedGoogleSearch || t.Hosted == "web_search" {
			req.WebSearch = true
		}
	}
	if gc := mapField(m, "generationConfig"); gc != nil {
		req.MaxTokens = intField(gc, "maxOutputTokens")
		req.Temp = floatPtrField(gc, "temperature")
		req.TopP = floatPtrField(gc, "topP")
		req.Stop = stringArr(gc["stopSequences"])
		if tc := mapField(m, "toolConfig"); tc != nil {
			_ = tc
		}
		if td, ok := gc["thinkingConfig"].(map[string]any); ok {
			if b, ok := td["includeThoughts"].(bool); ok && b {
				req.Thinking = true
			}
			if n := intField(td, "thinkingBudget"); n > 0 {
				req.Effort = effortFromBudget(n)
			}
		}
	}
	if fmc := mapField(m, "toolConfig"); fmc != nil {
		if fc := mapField(fmc, "functionCallingConfig"); fc != nil {
			mode := strField(fc, "mode")
			switch mode {
			case "NONE":
				req.ToolChoice.Mode = "none"
			case "AUTO":
				req.ToolChoice.Mode = "auto"
			case "ANY":
				req.ToolChoice.Mode = "required"
			case "VALIDATED":
				req.ToolChoice.Mode = "auto"
			}
			for _, av := range arrField(fc, "allowedFunctionNames") {
				if s, ok := av.(string); ok && req.ToolChoice.Name == "" {
					req.ToolChoice.Name = s
				}
			}
		}
	}
	decodeReasoningFace(m, req)
	fixSchemaBytes(body, req, "parameters")
	collectUnknownRaw(req, m, "gemini.", geminiKnownTop)
	return req, diags, nil
}

func geminiModelOf(v any) string {
	if s, ok := v.(string); ok {
		return strings.TrimPrefix(s, "models/")
	}
	return ""
}

func geminiPartsText(parts []any) string {
	var b strings.Builder
	for _, pv := range parts {
		if pm, ok := pv.(map[string]any); ok {
			b.WriteString(strField(pm, "text"))
		}
	}
	return b.String()
}

func decodeGeminiContent(cm map[string]any, diags *[]ir.ConversionDiagnostic) ir.Message {
	role := strField(cm, "role")
	// Gemini wire roles: user | model | function (tool results).
	switch role {
	case "model":
		role = "assistant"
	case "":
		role = "user"
	}
	var parts []ir.Part
	for _, pv := range arrField(cm, "parts") {
		if pm, ok := pv.(map[string]any); ok {
			parts = append(parts, decodeGeminiPart(pm, diags)...)
		}
	}
	if strField(cm, "role") == "function" {
		// functionResponse parts -> ToolResult cells
		var out []ir.Part
		for _, p := range parts {
			if p.Kind == ir.ToolResult {
				out = append(out, p)
			}
		}
		if len(out) > 0 {
			return ir.Message{Role: "tool", Parts: out}
		}
	}
	return ir.Message{Role: role, Parts: parts}
}

func decodeGeminiPart(pm map[string]any, diags *[]ir.ConversionDiagnostic) []ir.Part {
	sig := strField(pm, ThoughtSignature)
	if sig == "" {
		sig = strField(pm, ThoughtSignatureSnake)
	}
	applySig := func(p ir.Part) ir.Part {
		if sig != "" {
			p.Signature = sig
			p.SignedBy = SignatureDialectGemini
		}
		return p
	}
	if t := strField(pm, "text"); hasField(pm, "text") {
		p := applySig(ir.Part{Kind: ir.Text, Text: t})
		// thought parts in responses carry thought:true
		if boolField(pm, "thought") {
			p.Kind = ir.Thinking
		}
		return []ir.Part{p}
	}
	if fc, ok := pm["functionCall"].(map[string]any); ok {
		args := rawField(fc, "args")
		p := applySig(ir.Part{Kind: ir.ToolCall, ID: strField(fc, "id"), Name: strField(fc, "name"), Args: args})
		return []ir.Part{p}
	}
	if fr, ok := pm["functionResponse"].(map[string]any); ok {
		name := strField(fr, "name")
		text := ""
		if resp := mapField(fr, "response"); resp != nil {
			text = string(rawValue(resp))
			if s := strField(resp, "result"); s != "" {
				text = s
			} else if s := strField(resp, "error"); s != "" {
				text = s
			}
		}
		return []ir.Part{applySig(ir.Part{Kind: ir.ToolResult, CallID: strField(fr, "id"), Name: name, Text: text})}
	}
	if inline := mapField(pm, "inlineData"); inline != nil {
		return []ir.Part{applySig(ir.Part{Kind: ir.File, MediaType: strField(inline, "mimeType"), Data: strField(inline, "data")})}
	}
	if fd := mapField(pm, "fileData"); fd != nil {
		return []ir.Part{applySig(ir.Part{Kind: ir.File, URL: strField(fd, "fileUri"), MediaType: strField(fd, "mimeType")})}
	}
	if exec := mapField(pm, "executableCode"); exec != nil {
		return []ir.Part{applySig(ir.Part{Kind: ir.Text, Text: strField(exec, "code"), ESI: rawValue(pm)})}
	}
	if res := mapField(pm, "codeExecutionResult"); res != nil {
		return []ir.Part{applySig(ir.Part{Kind: ir.Text, Text: strField(res, "output"), ESI: rawValue(pm)})}
	}
	addDiag(diags, presDiag("unknown_gemini_part", "parts",
		fmt.Sprintf("unknown Gemini part carried opaquely in ESI: %v", sortedKeys(pm)), "gemini", "gemini"))
	return []ir.Part{applySig(ir.Part{Kind: ir.Text, ESI: rawValue(pm)})}
}

func decodeGeminiTools(arr []any, diags *[]ir.ConversionDiagnostic) []ir.Tool {
	var out []ir.Tool
	for _, tv := range arr {
		tm, ok := tv.(map[string]any)
		if !ok {
			continue
		}
		for _, fv := range arrField(tm, "functionDeclarations") {
			fm, ok := fv.(map[string]any)
			if !ok {
				continue
			}
			out = append(out, ir.Tool{Name: strField(fm, "name"), Description: strField(fm, "description"),
				Schema: rawField(fm, "parameters")})
		}
		for _, fv := range arrField(tm, "functionDecls") {
			fm, ok := fv.(map[string]any)
			if !ok {
				continue
			}
			out = append(out, ir.Tool{Name: strField(fm, "name"), Description: strField(fm, "description"),
				Schema: rawField(fm, "parameters")})
		}
		if hasField(tm, "googleSearch") {
			gs := mapField(tm, "googleSearch")
			var opts json.RawMessage
			if len(gs) > 0 {
				opts = rawValue(gs)
			}
			out = append(out, ir.Tool{Name: HostedGoogleSearch, Hosted: HostedGoogleSearch, HostedOpts: opts})
		}
		if hasField(tm, "googleSearchRetrieval") {
			out = append(out, ir.Tool{Name: HostedGoogleSearch, Hosted: HostedGoogleSearch})
		}
		if hasField(tm, "codeExecution") {
			out = append(out, ir.Tool{Name: "code_interpreter", Hosted: "code_interpreter"})
		}
		if hasField(tm, "urlContext") {
			addDiag(diags, presDiag("unsupported_hosted_tool", "tools.urlContext",
				"urlContext declaration has no normalized hosted cell; dropped", "gemini", "gemini"))
		}
	}
	return out
}

// ---------- gemini request encode ----------

func (c geminiCodec) EncodeRequest(req *ir.Request) ([]byte, []ir.ConversionDiagnostic, error) {
	if req == nil {
		return nil, nil, fmt.Errorf("dialect: nil request")
	}
	var diags []ir.ConversionDiagnostic
	out := map[string]any{}
	var contents []any
	for mi, m := range req.Messages {
		contents = append(contents, encodeGeminiMessage(m, req, mi, &diags))
	}
	if contents != nil {
		out["contents"] = contents
	}
	if req.System != "" {
		out["systemInstruction"] = map[string]any{"parts": []any{map[string]any{"text": req.System}}}
	}
	if tools := encodeGeminiTools(req, &diags); tools != nil {
		out["tools"] = tools
	}
	gc := map[string]any{}
	if req.MaxTokens != 0 {
		gc["maxOutputTokens"] = req.MaxTokens
	}
	if req.Temp != nil {
		gc["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		gc["topP"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		gc["stopSequences"] = req.Stop
	}
	if req.Thinking || req.Effort != "" {
		tc := map[string]any{"thinkingConfig": map[string]any{"includeThoughts": true}}
		if req.Effort != "" && req.Effort != "none" {
			tc["thinkingConfig"] = map[string]any{"includeThoughts": true, "thinkingBudget": budgetFromEffort(req.Effort)}
		}
		for k, v := range tc {
			gc[k] = v
		}
	}
	if len(gc) > 0 {
		out["generationConfig"] = gc
	}
	if req.ToolChoice.Mode != "" || req.ToolChoice.Name != "" {
		mode := "AUTO"
		switch req.ToolChoice.Mode {
		case "none":
			mode = "NONE"
		case "required":
			mode = "ANY"
		}
		fc := map[string]any{"mode": mode}
		if req.ToolChoice.Name != "" {
			fc["allowedFunctionNames"] = []string{req.ToolChoice.Name}
			if req.ToolChoice.Mode == "" {
				fc["mode"] = "ANY"
			}
		}
		out["toolConfig"] = map[string]any{"functionCallingConfig": fc}
	}
	mergeRawInto(out, req, "gemini", &diags)
	body, err := marshalBody(out)
	return body, diags, err
}

func encodeGeminiTools(req *ir.Request, diags *[]ir.ConversionDiagnostic) []any {
	var decls []any
	hasGoogle := false
	var googleObj any = map[string]any{}
	hasCode := false
	for _, t := range flattenTools(req.Tools) {
		if t.Hosted != "" {
			switch t.Hosted {
			case HostedGoogleSearch, "web_search":
				hasGoogle = true
				if opts := hostedOptsMap(t); len(opts) > 0 {
					googleObj = opts
				}
			case "code_interpreter", "code_execution":
				hasCode = true
			default:
				addDiag(diags, lossyDiag("unsupported_hosted_tool", "tools."+t.Hosted,
					fmt.Sprintf("hosted tool %s has no gemini counterpart; dropped", t.Hosted), req.SourceFormat, "gemini"))
				diagDroppedOpts(diags, req.SourceFormat, "gemini", t.Hosted, sortedKeys(hostedOptsMap(t)))
			}
			continue
		}
		if t.Custom != nil {
			addDiag(diags, lossyDiag("custom_tool_unrepresentable", "tools."+t.Name,
				fmt.Sprintf("custom tool %q has no gemini counterpart; declared as functionDeclaration with grammar in description", t.Name), req.SourceFormat, "gemini"))
			desc := t.Description
			if t.Custom.Definition != "" {
				desc += fmt.Sprintf("\n\nGrammar (%s):\n%s", t.Custom.Syntax, t.Custom.Definition)
			}
			decls = append(decls, map[string]any{"name": t.Name, "description": desc,
				"parameters": map[string]any{"type": "object", "properties": map[string]any{"input": map[string]any{"type": "string"}}}})
			continue
		}
		d := map[string]any{"name": toolFlatName(t)}
		if t.Description != "" {
			d["description"] = t.Description
		}
		if t.Schema != nil {
			var sv any
			if err := json.Unmarshal(t.Schema, &sv); err == nil {
				d["parameters"] = sv
			} else {
				d["parameters"] = t.Schema
			}
		}
		decls = append(decls, d)
	}
	var out []any
	if len(decls) > 0 {
		out = append(out, map[string]any{"functionDeclarations": decls})
	}
	if hasGoogle {
		out = append(out, map[string]any{"googleSearch": googleObj})
	}
	if hasCode {
		out = append(out, map[string]any{"codeExecution": map[string]any{}})
	}
	return out
}

func encodeGeminiMessage(m ir.Message, req *ir.Request, mi int, diags *[]ir.ConversionDiagnostic) map[string]any {
	role := m.Role
	wireRole := "user"
	switch role {
	case "assistant", "model":
		wireRole = "model"
	case "tool", "function":
		wireRole = "function"
	case "system", "developer":
		// system has its own cell; fold remaining parts as user text
		wireRole = "user"
	}
	path := fmt.Sprintf("contents[%d]", mi)
	var parts []any
	for _, p := range m.Parts {
		switch p.Kind {
		case ir.Text:
			part := map[string]any{"text": p.Text}
			parts = append(parts, part)
		case ir.Thinking:
			if len(p.Sealed) > 0 {
				addDiag(diags, lossyDiag("sealed_cell_dropped_cross_dialect", path+".sealed",
					fmt.Sprintf("sealed cell signed by %q has no gemini counterpart; dropped", p.SealedBy), req.SourceFormat, "gemini"))
			}
			if p.Signature != "" && p.SignedBy != SignatureDialectGemini {
				addDiag(diags, lossyDiag("signature_dropped_cross_dialect", path+".signature",
					fmt.Sprintf("signature signed by %q must never be emitted as a gemini thoughtSignature; dropped", p.SignedBy), req.SourceFormat, "gemini"))
				// never forge: omit the field entirely
			}
			if p.Text != "" {
				parts = append(parts, map[string]any{"text": p.Text, "thought": true})
			}
		case ir.ToolCall:
			name := encodeToolName(p.Name, req.Tools)
			var args any
			if isCustomTool(p.Name, req.Tools) {
				args = map[string]any{"input": p.Text}
			} else {
				args = argsObjectValue(argsString(p.Args, p.Text))
			}
			fc := map[string]any{"name": name, "args": args}
			if p.ID != "" {
				fc["id"] = p.ID
			}
			part := map[string]any{"functionCall": fc}
			if p.Signature != "" && p.SignedBy == SignatureDialectGemini {
				part[ThoughtSignature] = p.Signature
			} else if p.Signature != "" {
				addDiag(diags, lossyDiag("signature_dropped_cross_dialect", path+".signature",
					fmt.Sprintf("signature signed by %q must never be emitted as a gemini thoughtSignature; dropped", p.SignedBy), req.SourceFormat, "gemini"))
			}
			parts = append(parts, part)
		case ir.ToolResult:
			if len(p.Loads) > 0 || p.Name == "tool_search" {
				addDiag(diags, lossyDiag("tool_search_unrepresentable", path+".tool_search",
					"tool_search result has no gemini counterpart; dropped", req.SourceFormat, "gemini"))
				continue
			}
			fr := map[string]any{"name": p.Name, "response": map[string]any{"result": p.Text}}
			if p.CallID != "" {
				fr["id"] = p.CallID
			}
			parts = append(parts, map[string]any{"functionResponse": fr})
			for _, img := range p.Images {
				parts = append(parts, encodeGeminiMediaPart(img))
			}
		case ir.Image, ir.File:
			parts = append(parts, encodeGeminiMediaPart(p))
		case ir.WebSearch:
			addDiag(diags, lossyDiag("web_search_call_unrepresentable", path+".web_search",
				fmt.Sprintf("web search (query %q) has no gemini content counterpart; dropped", p.Text), req.SourceFormat, "gemini"))
		case ir.Advice:
			addDiag(diags, lossyDiag("advisor_unrepresentable", path+".advisor",
				"advisor call has no gemini counterpart; dropped", req.SourceFormat, "gemini"))
		case ir.CodeExec:
			addDiag(diags, lossyDiag("code_execution_unrepresentable", path+".code_execution",
				"code execution cell has no gemini counterpart; dropped", req.SourceFormat, "gemini"))
		default:
			addDiag(diags, presDiag("part_unrepresentable", path,
				fmt.Sprintf("part kind %q has no gemini counterpart; dropped", p.Kind), req.SourceFormat, "gemini"))
		}
	}
	return map[string]any{"role": wireRole, "parts": nonNilAny(parts)}
}

func encodeGeminiMediaPart(p ir.Part) map[string]any {
	if p.MediaType != "" && strings.HasPrefix(p.MediaType, "audio/") {
		return map[string]any{"inlineData": map[string]any{"mimeType": p.MediaType, "data": p.Data}}
	}
	if p.URL != "" && p.Data == "" {
		return map[string]any{"fileData": map[string]any{"fileUri": p.URL, "mimeType": p.MediaType}}
	}
	if p.Data != "" {
		return map[string]any{"inlineData": map[string]any{"mimeType": mediaOr(p.MediaType, "image/png"), "data": p.Data}}
	}
	return map[string]any{"fileData": map[string]any{"fileUri": p.URL}}
}

// ---------- gemini response decode ----------

func (c geminiCodec) DecodeResponse(body []byte) ([]ir.Event, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	var diags []ir.ConversionDiagnostic
	events := []ir.Event{{Kind: ir.KStart, MsgID: strField(m, "responseId"), Model: geminiModelOf(m["modelVersion"])}}
	if events[0].Model == "" {
		events[0].Model = strField(m, "model")
	}
	finish := ""
	for _, cv := range arrField(m, "candidates") {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		finish = strField(cm, "finishReason")
		if content := mapField(cm, "content"); content != nil {
			for _, pv := range arrField(content, "parts") {
				pm, ok := pv.(map[string]any)
				if !ok {
					continue
				}
				events = append(events, geminiPartEvents(pm, &diags)...)
			}
		}
		if gm := mapField(cm, "groundingMetadata"); gm != nil && len(events) > 0 {
			for i := len(events) - 1; i >= 0; i-- {
				if events[i].Kind == ir.KSearch {
					events[i].Hits = append(events[i].Hits, geminiGroundingHits(gm)...)
					break
				}
			}
		}
	}
	// grounding search without a query part still surfaces
	if gm := mapField(m, "groundingMetadata"); gm != nil {
		events = append(events, ir.Event{Kind: ir.KSearch, Hits: geminiGroundingHits(gm)})
	}
	events = append(events, ir.Event{Kind: ir.KStop, Stop: normalizeGeminiFinish(finish)})
	if u, ok := m["usageMetadata"].(map[string]any); ok {
		events = append(events, ir.Event{Kind: ir.KUsage, Usage: decodeGeminiUsage(u)})
	}
	return events, diags, nil
}

func geminiGroundingHits(gm map[string]any) []ir.Hit {
	var hits []ir.Hit
	for _, cv := range arrField(gm, "groundingChunks") {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		if web := mapField(cm, "web"); web != nil {
			hits = append(hits, ir.Hit{Title: strField(web, "title"), URL: strField(web, "uri")})
		}
	}
	return hits
}

func geminiPartEvents(pm map[string]any, diags *[]ir.ConversionDiagnostic) []ir.Event {
	sig := strField(pm, ThoughtSignature)
	if sig == "" {
		sig = strField(pm, ThoughtSignatureSnake)
	}
	if fc, ok := pm["functionCall"].(map[string]any); ok {
		evs := []ir.Event{{Kind: ir.KToolStart, ID: strField(fc, "id"), Name: strField(fc, "name")}}
		if a := rawField(fc, "args"); a != nil {
			evs = append(evs, ir.Event{Kind: ir.KToolArgs, ID: strField(fc, "id"), Name: strField(fc, "name"), Text: string(a)})
		}
		if sig != "" {
			evs = append(evs, ir.Event{Kind: ir.KSig, Text: sig, Name: SignatureDialectGemini})
		}
		return evs
	}
	if t := strField(pm, "text"); hasField(pm, "text") {
		if boolField(pm, "thought") {
			evs := []ir.Event{{Kind: ir.KThinkStart}}
			if t != "" {
				evs = append(evs, ir.Event{Kind: ir.KThink, Text: t})
			}
			if sig != "" {
				evs = append(evs, ir.Event{Kind: ir.KSig, Text: sig, Name: SignatureDialectGemini})
			}
			return evs
		}
		return []ir.Event{{Kind: ir.KText, Text: t}}
	}
	if exec := mapField(pm, "executableCode"); exec != nil {
		return []ir.Event{{Kind: ir.KText, Text: strField(exec, "code"), RawMessage: rawValue(pm)}}
	}
	if res := mapField(pm, "codeExecutionResult"); res != nil {
		return []ir.Event{{Kind: ir.KText, Text: strField(res, "output"), RawMessage: rawValue(pm)}}
	}
	addDiag(diags, presDiag("unknown_gemini_part", "parts",
		"unknown Gemini response part carried opaquely", "gemini", "gemini"))
	return []ir.Event{{Kind: ir.KText, Text: strField(pm, "text"), RawMessage: rawValue(pm)}}
}

func normalizeGeminiFinish(f string) string {
	switch strings.ToUpper(f) {
	case "STOP", "":
		return "stop"
	case "MAX_TOKENS":
		return "length"
	case "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "LANGUAGE", "IMAGE_SAFETY":
		return "filter"
	default:
		return strings.ToLower(f)
	}
}

func geminiWireFinish(stop string) string {
	switch stop {
	case "length":
		return "MAX_TOKENS"
	case "filter":
		return "SAFETY"
	case "tool":
		return "STOP"
	default:
		return "STOP"
	}
}

func decodeGeminiUsage(u map[string]any) ir.Usage {
	return ir.Usage{
		Input:      intField(u, "promptTokenCount"),
		Output:     intField(u, "candidatesTokenCount"),
		CacheRead:  intField(u, "cachedContentTokenCount"),
		Reasoning:  intField(u, "thoughtsTokenCount"),
		CacheWrite: intField(u, "cacheCreationInputTokenCount"),
	}
}

func encodeGeminiUsage(u ir.Usage) map[string]any {
	out := map[string]any{
		"promptTokenCount":     u.Input,
		"candidatesTokenCount": u.Output,
		"totalTokenCount":      u.Input + u.Output,
	}
	if u.CacheRead != 0 {
		out["cachedContentTokenCount"] = u.CacheRead
	}
	if u.Reasoning != 0 {
		out["thoughtsTokenCount"] = u.Reasoning
	}
	return out
}

// ---------- gemini response encode ----------

func (c geminiCodec) EncodeResponse(events []ir.Event) ([]byte, []ir.ConversionDiagnostic, error) {
	var diags []ir.ConversionDiagnostic
	msgID, model := "", ""
	var parts []any
	var pendingTool *struct {
		id, name string
	}
	flushTool := func() {
		if pendingTool == nil {
			return
		}
		pendingTool = nil
	}
	stop := "stop"
	var usage *ir.Usage
	var textBuf strings.Builder
	flushText := func() {
		if textBuf.Len() > 0 {
			parts = append(parts, map[string]any{"text": textBuf.String()})
			textBuf.Reset()
		}
	}
	sigForNextTool := ""
	for _, ev := range events {
		switch ev.Kind {
		case ir.KStart:
			msgID, model = ev.MsgID, ev.Model
		case ir.KText:
			flushTool()
			textBuf.WriteString(ev.Text)
		case ir.KThink:
			flushText()
			flushTool()
			parts = append(parts, map[string]any{"text": ev.Text, "thought": true})
		case ir.KSig:
			if ev.Name == SignatureDialectGemini {
				sigForNextTool = ev.Text
			} else if ev.Text != "" {
				addDiag(&diags, lossyDiag("signature_dropped_cross_dialect", "parts.signature",
					fmt.Sprintf("signature from %q must never be emitted as a gemini thoughtSignature; dropped", ev.Name), "", "gemini"))
			}
		case ir.KSealed:
			addDiag(&diags, lossyDiag("sealed_cell_dropped_cross_dialect", "parts.sealed",
				fmt.Sprintf("sealed cell signed by %q has no gemini counterpart; dropped", ev.Name), "", "gemini"))
		case ir.KToolStart:
			flushText()
			flushTool()
			pendingTool = &struct {
				id, name string
			}{id: ev.ID, name: ev.Name}
			// args follow as KToolArgs; materialize on first args event
			parts = append(parts, map[string]any{"functionCall": map[string]any{"name": ev.Name, "args": map[string]any{}}})
			if ev.ID != "" {
				if fc, ok := parts[len(parts)-1].(map[string]any)["functionCall"].(map[string]any); ok {
					fc["id"] = ev.ID
				}
			}
			if sigForNextTool != "" {
				if part, ok := parts[len(parts)-1].(map[string]any); ok {
					part[ThoughtSignature] = sigForNextTool
				}
				sigForNextTool = ""
			}
		case ir.KToolArgs:
			if pendingTool == nil {
				flushText()
				fc := map[string]any{"name": ev.Name, "args": argsObjectValue(ev.Text)}
				part := map[string]any{"functionCall": fc}
				if ev.ID != "" {
					fc["id"] = ev.ID
				}
				if sigForNextTool != "" {
					part[ThoughtSignature] = sigForNextTool
					sigForNextTool = ""
				}
				parts = append(parts, part)
				pendingTool = &struct {
					id, name string
				}{id: ev.ID, name: ev.Name}
				continue
			}
			// find the just-created functionCall part and set args
			for i := len(parts) - 1; i >= 0; i-- {
				if pm, ok := parts[i].(map[string]any); ok {
					if fc, ok := pm["functionCall"].(map[string]any); ok {
						fc["args"] = argsObjectValue(ev.Text)
						break
					}
				}
			}
		case ir.KSearch:
			flushText()
			flushTool()
			addDiag(&diags, lossyDiag("web_search_call_unrepresentable", "parts.web_search",
				fmt.Sprintf("web search result (query %q) has no gemini response part; dropped", ev.Text), "", "gemini"))
			if len(ev.Hits) > 0 {
				var chunks []any
				for _, h := range ev.Hits {
					chunks = append(chunks, map[string]any{"web": map[string]any{"title": h.Title, "uri": h.URL}})
				}
				parts = append(parts, map[string]any{"text": "", "_groundingChunks": chunks})
			}
		case ir.KAdvice:
			addDiag(&diags, lossyDiag("advisor_unrepresentable", "parts.advisor",
				"advisor call has no gemini counterpart; dropped", "", "gemini"))
		case ir.KStop:
			stop = ev.Stop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			flushText()
			parts = append(parts, map[string]any{"text": ev.Text})
		case ir.KThinkStart, ir.KAlive:
		}
	}
	flushText()
	flushTool()
	out := map[string]any{
		"candidates": []any{map[string]any{
			"content":      map[string]any{"role": "model", "parts": nonNilAny(parts)},
			"finishReason": geminiWireFinish(stop),
		}},
	}
	if msgID != "" {
		out["responseId"] = msgID
	}
	if model != "" {
		out["modelVersion"] = model
	}
	if usage != nil {
		out["usageMetadata"] = encodeGeminiUsage(*usage)
	}
	body, err := marshalBody(out)
	return body, diags, err
}

func nonNilAny(a []any) []any {
	if a == nil {
		return []any{}
	}
	return a
}

// ---------- gemini stream decode/encode ----------

func (c geminiCodec) DecodeStream(r io.Reader, sink func(ir.Event) error) error {
	// Gemini streaming is newline-delimited JSON chunks (streamGenerateContent
	// with alt=sse uses SSE data: frames; bare NDJSON lines are also seen).
	// Support both: read line-wise, strip an optional "data:" prefix.
	br := newLineReader(r)
	started := false
	usageSent := false
	for {
		line, ok := br.next()
		if !ok {
			break
		}
		data := strings.TrimSpace(line)
		if strings.HasPrefix(data, "data:") {
			data = strings.TrimSpace(strings.TrimPrefix(data, "data:"))
		}
		if data == "" || data == "[DONE]" {
			continue
		}
		m, err := parseObj([]byte(data))
		if err != nil {
			continue
		}
		var emit []ir.Event
		if !started {
			emit = append(emit, ir.Event{Kind: ir.KStart, MsgID: strField(m, "responseId"), Model: strField(m, "modelVersion")})
			started = true
		}
		for _, cv := range arrField(m, "candidates") {
			cm, ok := cv.(map[string]any)
			if !ok {
				continue
			}
			if content := mapField(cm, "content"); content != nil {
				for _, pv := range arrField(content, "parts") {
					if pm, ok := pv.(map[string]any); ok {
						var d []ir.ConversionDiagnostic
						emit = append(emit, geminiPartEvents(pm, &d)...)
					}
				}
			}
			if fr := strField(cm, "finishReason"); fr != "" {
				emit = append(emit, ir.Event{Kind: ir.KStop, Stop: normalizeGeminiFinish(fr)})
			}
		}
		if u, ok := m["usageMetadata"].(map[string]any); ok && !usageSent {
			emit = append(emit, ir.Event{Kind: ir.KUsage, Usage: decodeGeminiUsage(u)})
			usageSent = true
		}
		for _, e := range emit {
			if err := sink(e); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c geminiCodec) EncodeStream(w io.Writer, next func() (ir.Event, bool)) error {
	src := &evSource{next: next}
	var msgID, model string
	var usage *ir.Usage
	stop := "stop"
	sigForNext := ""
	var textBuf strings.Builder
	flushChunk := func() error {
		if textBuf.Len() == 0 {
			return nil
		}
		text := textBuf.String()
		textBuf.Reset()
		chunk := map[string]any{
			"candidates": []any{map[string]any{
				"content": map[string]any{"role": "model", "parts": []any{map[string]any{"text": text}}},
			}},
		}
		if msgID != "" {
			chunk["responseId"] = msgID
		}
		if model != "" {
			chunk["modelVersion"] = model
		}
		b, err := marshalBody(chunk)
		if err != nil {
			return err
		}
		_, err = w.Write(append(b, '\n'))
		return err
	}
	for {
		ev, ok := src.get()
		if !ok {
			break
		}
		switch ev.Kind {
		case ir.KStart:
			msgID, model = ev.MsgID, ev.Model
		case ir.KText:
			textBuf.WriteString(src.mergedText(ev))
		case ir.KThink:
			if err := flushChunk(); err != nil {
				return err
			}
			text := src.mergedText(ev)
			part := map[string]any{"text": text, "thought": true}
			chunk := map[string]any{"candidates": []any{map[string]any{
				"content": map[string]any{"role": "model", "parts": []any{part}}}}}
			b, err := marshalBody(chunk)
			if err != nil {
				return err
			}
			if _, err := w.Write(append(b, '\n')); err != nil {
				return err
			}
		case ir.KSig:
			if ev.Name == SignatureDialectGemini {
				sigForNext = ev.Text
			}
		case ir.KToolStart:
			if err := flushChunk(); err != nil {
				return err
			}
			args := ev.Text
			if p, ok := src.peek(); ok && p.Kind == ir.KToolArgs {
				src.get()
				args += p.Text
			}
			fc := map[string]any{"name": ev.Name, "args": argsObjectValue(args)}
			if ev.ID != "" {
				fc["id"] = ev.ID
			}
			part := map[string]any{"functionCall": fc}
			if sigForNext != "" {
				part[ThoughtSignature] = sigForNext
				sigForNext = ""
			}
			chunk := map[string]any{"candidates": []any{map[string]any{
				"content": map[string]any{"role": "model", "parts": []any{part}}}}}
			b, err := marshalBody(chunk)
			if err != nil {
				return err
			}
			if _, err := w.Write(append(b, '\n')); err != nil {
				return err
			}
		case ir.KStop:
			stop = ev.Stop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			textBuf.WriteString(ev.Text)
		case ir.KSearch, ir.KAdvice, ir.KSealed, ir.KThinkStart, ir.KAlive:
			// no gemini stream frame (diagnostics live on EncodeResponse)
			continue
		}
	}
	if err := flushChunk(); err != nil {
		return err
	}
	final := map[string]any{"candidates": []any{map[string]any{
		"content":      map[string]any{"role": "model", "parts": []any{}},
		"finishReason": geminiWireFinish(stop),
	}}}
	if msgID != "" {
		final["responseId"] = msgID
	}
	if model != "" {
		final["modelVersion"] = model
	}
	if usage != nil {
		final["usageMetadata"] = encodeGeminiUsage(*usage)
	}
	b, err := marshalBody(final)
	if err != nil {
		return err
	}
	_, err = w.Write(append(b, '\n'))
	return err
}

// lineReader is a minimal bufio-based line splitter (avoids importing bufio
type lineReader struct {
	r   io.Reader
	buf []byte
	// lines holds complete lines split out of buf at reader EOF (a
	// reader may hand the whole remaining body over in one (n>0,
	// io.EOF) call — see next), drained by later next() calls.
	lines []string
	// eof is set once the reader returned an error: buf/lines are
	// drained exactly once, then next() answers ("", false) without
	// re-reading (a re-read could block on a live connection).
	eof bool
}

func newLineReader(r io.Reader) *lineReader { return &lineReader{r: r} }

func (l *lineReader) next() (string, bool) {
	if len(l.lines) > 0 {
		line := l.lines[0]
		l.lines = l.lines[1:]
		return line, true
	}
	if l.eof {
		return "", false
	}
	chunk := make([]byte, 4096)
	for {
		if i := indexByte(l.buf, '\n'); i >= 0 {
			line := string(l.buf[:i])
			l.buf = l.buf[i+1:]
			return strings.TrimRight(line, "\r"), true
		}
		n, err := l.r.Read(chunk)
		if n > 0 {
			l.buf = append(l.buf, chunk[:n]...)
		}
		if err != nil {
			l.eof = true
			// Split whatever is left exactly like the in-loop branch:
			// every '\n' ends a line, a tail without '\n' is the final
			// line. A reader can return (n>0, io.EOF) in ONE call (an
			// http body with an exact Content-Length does exactly
			// this) — the whole body then lands in buf at once and
			// must be split here, not returned as one merged line
			// (that merge broke parseObj and yielded zero events).
			l.splitEOF()
			if len(l.lines) > 0 {
				line := l.lines[0]
				l.lines = l.lines[1:]
				return line, true
			}
			return "", false
		}
	}
}

// splitEOF drains l.buf into complete lines at reader EOF: every '\n'
// terminates a line (trailing '\r' trimmed, same as the in-loop split);
// a trailing chunk without '\n' is the last line.
func (l *lineReader) splitEOF() {
	for {
		i := indexByte(l.buf, '\n')
		if i < 0 {
			break
		}
		l.lines = append(l.lines, strings.TrimRight(string(l.buf[:i]), "\r"))
		l.buf = l.buf[i+1:]
	}
	if len(l.buf) > 0 {
		l.lines = append(l.lines, strings.TrimRight(string(l.buf), "\r\n"))
		l.buf = nil
	}
}

func indexByte(b []byte, c byte) int {
	for i, x := range b {
		if x == c {
			return i
		}
	}
	return -1
}
