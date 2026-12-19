package pipeline

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

import "agentfacade/internal/dialect"

const (
	// responsesHistoryInputItemsLimit is the page size requested from the
	// origin's /input_items listing (the snapshot boundary matches the
	// OpenAI input_items API shape: limit/order/after).
	responsesHistoryInputItemsLimit = 100
	// responsesHistoryMaxPages bounds pagination so a broken origin that
	// keeps answering has_more=true cannot spin forever.
	responsesHistoryMaxPages = 1000
	// responsesHistoryMaxBody bounds one history JSON response read.
	responsesHistoryMaxBody = 32 << 20
	// responsesHistoryMaxErrBody bounds the upstream error body kept on a
	// non-2xx history fetch reply.
	responsesHistoryMaxErrBody = 64 << 10
)

var (
	// ErrResponsesHistoryEmpty reports that the origin handed back neither
	// input items nor output items: restoring an empty history would silently
	// drop the conversation context, so it is an explicit error.
	ErrResponsesHistoryEmpty = errors.New("pipeline: responses history is empty at origin")
	// ErrResponsesHistoryInvalid reports a malformed origin history payload
	// (bad page shape, non-object item, mismatched response id, stalled
	// cursor, ...).
	ErrResponsesHistoryInvalid = errors.New("pipeline: invalid responses history at origin")
)

// responsesHistoryObject is the subset of a Responses response object the
// history fetch reads: the identity check plus the fallback input and the
// output items appended after the input items.
type responsesHistoryObject struct {
	ID     string            `json:"id"`
	Input  json.RawMessage   `json:"input"`
	Output []json.RawMessage `json:"output"`
}

// responsesHistoryBaseURL resolves the origin's /responses resource base from
// the Upstream base/path. It follows the same strict append rule as the
// forward path: no invented /v1 segment, and an explicit Upstream.Path is
// reused verbatim (trimmed of trailing slashes), defaulting to /responses.
func responsesHistoryBaseURL(up Upstream) (string, error) {
	if strings.TrimSpace(up.Base) == "" {
		return "", errNoUpstream
	}
	base := strings.TrimRight(up.Base, "/")
	path := strings.TrimSpace(up.Path)
	if path == "" {
		path = upstreamPath(dialect.DialectResponses, false)
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	path = strings.TrimRight(path, "/")
	if path == "" || path == "/" {
		path = upstreamPath(dialect.DialectResponses, false)
	}
	return base + path, nil
}

// rewriteTopLevelModelRaw replaces the top-level "model" member of a JSON
// object request body while keeping every other byte verbatim (field order,
// whitespace, HTML-heavy strings, unknown members, and the expanded
// Responses input array). Only the model value bytes change; when the body
// has no top-level "model" member one is appended before the closing brace.
// Used by the PassthroughBody path when an aggregate target rewrites the
// published alias to its upstream model.
func rewriteTopLevelModelRaw(body []byte, model string) ([]byte, error) {
	if !json.Valid(body) {
		return nil, fmt.Errorf("parse request body: invalid JSON")
	}
	encoded, err := json.Marshal(model)
	if err != nil {
		return nil, err
	}
	start := skipJSONWhitespace(body, 0)
	if start >= len(body) || body[start] != '{' {
		return nil, fmt.Errorf("parse request body: top-level value is not an object")
	}
	type span struct{ start, end int }
	var modelSpans []span
	memberCount := 0
	closeIdx := -1
	i := skipJSONWhitespace(body, start+1)
	for {
		if i >= len(body) {
			return nil, fmt.Errorf("parse request body: unterminated object")
		}
		if body[i] == '}' {
			closeIdx = i
			i++
			break
		}
		if body[i] != '"' {
			return nil, fmt.Errorf("parse request body: expected object key at byte %d", i)
		}
		keyStart := i
		keyEnd, serr := scanJSONStringEnd(body, i)
		if serr != nil {
			return nil, fmt.Errorf("parse request body: %w", serr)
		}
		var key string
		if uerr := json.Unmarshal(body[keyStart:keyEnd], &key); uerr != nil {
			return nil, fmt.Errorf("parse request body: %w", uerr)
		}
		i = skipJSONWhitespace(body, keyEnd)
		if i >= len(body) || body[i] != ':' {
			return nil, fmt.Errorf("parse request body: missing ':' at byte %d", i)
		}
		i = skipJSONWhitespace(body, i+1)
		valueStart := i
		valueEnd, verr := scanJSONValueEnd(body, i)
		if verr != nil {
			return nil, fmt.Errorf("parse request body: %w", verr)
		}
		memberCount++
		if key == "model" {
			modelSpans = append(modelSpans, span{valueStart, valueEnd})
		}
		i = skipJSONWhitespace(body, valueEnd)
		if i >= len(body) {
			return nil, fmt.Errorf("parse request body: unterminated object")
		}
		switch body[i] {
		case ',':
			i = skipJSONWhitespace(body, i+1)
			continue
		case '}':
			closeIdx = i
			i++
		default:
			return nil, fmt.Errorf("parse request body: unexpected byte %q at %d", body[i], i)
		}
		break
	}
	// Make sure only whitespace follows the closing brace.
	if skipJSONWhitespace(body, i) != len(body) {
		return nil, fmt.Errorf("parse request body: trailing data after object")
	}
	if len(modelSpans) > 0 {
		out := make([]byte, 0, len(body)+len(encoded))
		prev := 0
		for _, s := range modelSpans {
			out = append(out, body[prev:s.start]...)
			out = append(out, encoded...)
			prev = s.end
		}
		out = append(out, body[prev:]...)
		return out, nil
	}
	if closeIdx < 0 {
		return nil, fmt.Errorf("parse request body: unterminated object")
	}
	out := make([]byte, 0, len(body)+len(encoded)+8)
	out = append(out, body[:closeIdx]...)
	if memberCount == 0 {
		out = append(out, `"model":`...)
	} else {
		out = append(out, `,"model":`...)
	}
	out = append(out, encoded...)
	out = append(out, body[closeIdx:]...)
	return out, nil
}

// skipJSONWhitespace advances past JSON whitespace bytes.
func skipJSONWhitespace(b []byte, i int) int {
	for i < len(b) {
		switch b[i] {
		case ' ', '\t', '\n', '\r':
			i++
		default:
			return i
		}
	}
	return i
}

// scanJSONStringEnd returns the byte index just past the closing quote of a
// JSON string starting at b[i] == '"'.
func scanJSONStringEnd(b []byte, i int) (int, error) {
	if i >= len(b) || b[i] != '"' {
		return 0, fmt.Errorf("expected string at byte %d", i)
	}
	for j := i + 1; j < len(b); j++ {
		switch b[j] {
		case '\\':
			j++
		case '"':
			return j + 1, nil
		}
	}
	return 0, fmt.Errorf("unterminated string at byte %d", i)
}

// scanJSONValueEnd returns the byte index just past the JSON value starting
// at b[i]. The body is already known to be valid JSON, so the scan only has
// to respect string escapes and nested objects/arrays.
func scanJSONValueEnd(b []byte, i int) (int, error) {
	if i >= len(b) {
		return 0, fmt.Errorf("missing value at byte %d", i)
	}
	switch b[i] {
	case '"':
		return scanJSONStringEnd(b, i)
	case '{', '[':
		depth := 0
		for j := i; j < len(b); j++ {
			switch b[j] {
			case '"':
				end, err := scanJSONStringEnd(b, j)
				if err != nil {
					return 0, err
				}
				j = end - 1
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					return j + 1, nil
				}
			}
		}
		return 0, fmt.Errorf("unterminated container at byte %d", i)
	default:
		for j := i; j < len(b); j++ {
			switch b[j] {
			case ' ', '\t', '\n', '\r', ',', '}', ']':
				return j, nil
			}
		}
		return len(b), nil
	}
}

// newResponsesHistoryRequest builds one GET against the origin using the same
// header treatment as the forward path: gateway-owned Accept/Authorization
// layered over client passthrough + platform header templates + attribution
// (x-request-id, x-account-id) via applyForwardedHeaders. Authorization is
// always the origin account key when present and is never client-passthrough
// (the deny-list drops it and the gateway-owned value wins).
func newResponsesHistoryRequest(ctx context.Context, up Upstream, rawURL string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, fmt.Errorf("pipeline: build responses history request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	if strings.TrimSpace(up.APIKey) != "" {
		req.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	if err := applyForwardedHeaders(ctx, req.Header, up, nil); err != nil {
		return nil, err
	}
	return req, nil
}

// fetchResponsesHistoryJSON performs one GET and returns the 2xx body. A
// non-2xx reply is an *UpstreamError carrying the status and a bounded body
// copy (the same typed error the forward path uses).
func fetchResponsesHistoryJSON(ctx context.Context, up Upstream, rawURL string) ([]byte, error) {
	req, err := newResponsesHistoryRequest(ctx, up, rawURL)
	if err != nil {
		return nil, err
	}
	resp, err := up.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("pipeline: GET responses history %s: %w", rawURL, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, responsesHistoryMaxErrBody))
		return nil, &UpstreamError{Status: resp.StatusCode, Body: body}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, responsesHistoryMaxBody))
	if err != nil {
		return nil, fmt.Errorf("pipeline: read responses history reply: %w", err)
	}
	return body, nil
}

// responsesHistoryItem validates that one raw item is a JSON object and
// returns a trimmed copy, preserving the item's raw bytes so untouched fields
// survive expansion verbatim.
func responsesHistoryItem(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, fmt.Errorf("%w: history item is not a JSON object", ErrResponsesHistoryInvalid)
	}
	return append(json.RawMessage(nil), trimmed...), nil
}

// extractOriginResponseInputItems turns a response object's input field into
// Responses item objects: string -> one user message with an input_text part,
// array -> each item raw, object -> one item raw, null/absent -> empty.
func extractOriginResponseInputItems(raw json.RawMessage) ([]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return []json.RawMessage{}, nil
	}
	switch trimmed[0] {
	case '[':
		var arr []json.RawMessage
		if err := json.Unmarshal(trimmed, &arr); err != nil {
			return nil, fmt.Errorf("%w: response input array: %v", ErrResponsesHistoryInvalid, err)
		}
		out := make([]json.RawMessage, 0, len(arr))
		for _, item := range arr {
			v, err := responsesHistoryItem(item)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		return out, nil
	case '{':
		item, err := responsesHistoryItem(trimmed)
		if err != nil {
			return nil, err
		}
		return []json.RawMessage{item}, nil
	case '"':
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return nil, fmt.Errorf("%w: response input string: %v", ErrResponsesHistoryInvalid, err)
		}
		// Match the gateway's own string-input normalization (extractResponses
		// InputItems in httpapi): one user message carrying an input_text part.
		item := map[string]any{
			"type": "message",
			"role": "user",
			"content": []any{
				map[string]any{"type": "input_text", "text": text},
			},
		}
		b, err := json.Marshal(item)
		if err != nil {
			return nil, err
		}
		return []json.RawMessage{b}, nil
	default:
		return nil, fmt.Errorf("%w: unsupported response input value", ErrResponsesHistoryInvalid)
	}
}

// inputItemsEndpointUnavailable reports whether a first-page /input_items
// failure means the endpoint itself is unavailable (404/405/501), the only
// case that may fall back to the response object's input field. Auth, server
// and other failures stay hard errors.
func inputItemsEndpointUnavailable(err error) bool {
	var ue *UpstreamError
	if !errors.As(err, &ue) {
		return false
	}
	switch ue.Status {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return true
	}
	return false
}

// fetchOriginInputItems pages GET <base>/<id>/input_items?limit=100&order=asc
// (adding after=<last_id> when has_more=true). A direct JSON array response is
// accepted as a single complete page. It returns (items, unavailable, err):
// unavailable=true only when the very first page answered 404/405/501, in
// which case the caller falls back to the response object's input field.
func fetchOriginInputItems(ctx context.Context, up Upstream, base, responseID string) ([]json.RawMessage, bool, error) {
	endpoint := base + "/" + url.PathEscape(responseID) + "/input_items"
	items := []json.RawMessage{}
	seenCursors := map[string]bool{}
	cursor := ""
	for page := 0; page < responsesHistoryMaxPages; page++ {
		query := url.Values{}
		query.Set("limit", strconv.Itoa(responsesHistoryInputItemsLimit))
		query.Set("order", "asc")
		if cursor != "" {
			query.Set("after", cursor)
		}
		pageURL := endpoint + "?" + query.Encode()
		raw, err := fetchResponsesHistoryJSON(ctx, up, pageURL)
		if err != nil {
			if page == 0 && inputItemsEndpointUnavailable(err) {
				return nil, true, nil
			}
			return nil, false, fmt.Errorf("fetch responses input_items page %d: %w", page+1, err)
		}
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 {
			return nil, false, fmt.Errorf("%w: empty input_items page %d", ErrResponsesHistoryInvalid, page+1)
		}
		if trimmed[0] == '[' {
			var arr []json.RawMessage
			if err := json.Unmarshal(trimmed, &arr); err != nil {
				return nil, false, fmt.Errorf("%w: input_items array: %v", ErrResponsesHistoryInvalid, err)
			}
			for _, item := range arr {
				v, verr := responsesHistoryItem(item)
				if verr != nil {
					return nil, false, verr
				}
				items = append(items, v)
			}
			return items, false, nil
		}
		if trimmed[0] != '{' {
			return nil, false, fmt.Errorf("%w: input_items page is not an object or array", ErrResponsesHistoryInvalid)
		}
		var pageBody struct {
			Data    []json.RawMessage `json:"data"`
			LastID  string            `json:"last_id"`
			HasMore bool              `json:"has_more"`
		}
		if err := json.Unmarshal(trimmed, &pageBody); err != nil {
			return nil, false, fmt.Errorf("%w: decode input_items page %d: %v", ErrResponsesHistoryInvalid, page+1, err)
		}
		for _, item := range pageBody.Data {
			v, verr := responsesHistoryItem(item)
			if verr != nil {
				return nil, false, verr
			}
			items = append(items, v)
		}
		if !pageBody.HasMore {
			return items, false, nil
		}
		if len(pageBody.Data) == 0 {
			return nil, false, fmt.Errorf("%w: input_items page %d is empty but has_more=true", ErrResponsesHistoryInvalid, page+1)
		}
		next := strings.TrimSpace(pageBody.LastID)
		if next == "" {
			return nil, false, fmt.Errorf("%w: input_items page %d has_more=true with empty last_id", ErrResponsesHistoryInvalid, page+1)
		}
		if seenCursors[next] || next == cursor {
			return nil, false, fmt.Errorf("%w: input_items pagination repeated cursor %q", ErrResponsesHistoryInvalid, next)
		}
		seenCursors[next] = true
		cursor = next
	}
	return nil, false, fmt.Errorf("%w: input_items pagination exceeded %d pages", ErrResponsesHistoryInvalid, responsesHistoryMaxPages)
}

// FetchResponsesHistory downloads one earlier Responses exchange from its
// origin upstream. It always reads the response object first (validating its
// id and parsing its output items), then pages /responses/<id>/input_items
// and only falls back to the already-fetched response object's input field
// when the very first input_items page is unavailable (404/405/501). Other
// errors fail hard. The returned order is always input items then output items.
func FetchResponsesHistory(ctx context.Context, up Upstream, responseID string) (inputItems, outputItems []json.RawMessage, err error) {
	if strings.TrimSpace(responseID) == "" {
		return nil, nil, fmt.Errorf("%w: empty response id", ErrResponsesHistoryInvalid)
	}
	base, err := responsesHistoryBaseURL(up)
	if err != nil {
		return nil, nil, err
	}
	responseURL := base + "/" + url.PathEscape(responseID)
	raw, err := fetchResponsesHistoryJSON(ctx, up, responseURL)
	if err != nil {
		return nil, nil, fmt.Errorf("fetch responses object: %w", err)
	}
	var obj responsesHistoryObject
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, nil, fmt.Errorf("%w: decode response object: %v", ErrResponsesHistoryInvalid, err)
	}
	if obj.ID != "" && obj.ID != responseID {
		return nil, nil, fmt.Errorf("%w: origin response id %q does not match requested %q", ErrResponsesHistoryInvalid, obj.ID, responseID)
	}
	outputItems = make([]json.RawMessage, 0, len(obj.Output))
	for _, item := range obj.Output {
		v, verr := responsesHistoryItem(item)
		if verr != nil {
			return nil, nil, verr
		}
		outputItems = append(outputItems, v)
	}
	inputItems, fallbackInput, err := fetchOriginInputItems(ctx, up, base, responseID)
	if err != nil {
		return nil, nil, err
	}
	if fallbackInput {
		inputItems, err = extractOriginResponseInputItems(obj.Input)
		if err != nil {
			return nil, nil, err
		}
	}
	if inputItems == nil {
		inputItems = []json.RawMessage{}
	}
	if len(inputItems) == 0 && len(outputItems) == 0 {
		return nil, nil, fmt.Errorf("%w: previous response %q has no input or output items", ErrResponsesHistoryEmpty, responseID)
	}
	return inputItems, outputItems, nil
}

// FetchResponsesHistoryItems is FetchResponsesHistory flattened into the
// gateway's single ordered history slice: input items followed by output
// items.
func FetchResponsesHistoryItems(ctx context.Context, up Upstream, responseID string) ([]json.RawMessage, error) {
	inputItems, outputItems, err := FetchResponsesHistory(ctx, up, responseID)
	if err != nil {
		return nil, err
	}
	items := make([]json.RawMessage, 0, len(inputItems)+len(outputItems))
	items = append(items, inputItems...)
	items = append(items, outputItems...)
	return items, nil
}
