package pluginrt

// Minimal URL and URLSearchParams globals for plugin modules. Bare moejs has
// neither, and its webapi package requires an event loop and installs fetch /
// Streams / Request / Response — globals pluginrt deliberately does not
// expose (magpie discipline, see package doc). Real plugins use `new URL(...)`
// and `new URLSearchParams(...)` on request and login paths (qoder PKCE poll,
// sensenova login_challenge/authorization-code parsing, qiniu/tokenrhythm
// endpoint joining), so the runtime installs just these two constructors.

import (
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/MoeForge/moejs"
	"github.com/MoeForge/moejs/engine"
)

type webPair struct{ key, value string }

// webURLState is shared by a URL value and its searchParams object: writes
// through URLSearchParams are reflected by URL.toString()/toJSON().
type webURLState struct {
	scheme   string
	host     string
	hostname string
	port     string
	path     string
	fragment string
	pairs    []webPair
}

func installWebGlobals(rt *moejs.Runtime) error {
	r := rt.Realm()
	urlCtor := r.NewNativeConstructor(engine.FromGoString("URL"), 1, nil,
		func(_ *engine.Realm, args []engine.Value, _ *engine.Object) (engine.Value, error) {
			return newWebURLValue(rt, args)
		})
	if err := rt.SetGlobal("URL", engine.ObjectValue(urlCtor)); err != nil {
		return fmt.Errorf("pluginrt: install URL: %w", err)
	}
	paramsCtor := r.NewNativeConstructor(engine.FromGoString("URLSearchParams"), 0, nil,
		func(_ *engine.Realm, args []engine.Value, _ *engine.Object) (engine.Value, error) {
			state, err := webParamsFromArg(rt, moejs.Arg(args, 0))
			if err != nil {
				return engine.Undefined(), err
			}
			return webParamsObject(rt, state)
		})
	if err := rt.SetGlobal("URLSearchParams", engine.ObjectValue(paramsCtor)); err != nil {
		return fmt.Errorf("pluginrt: install URLSearchParams: %w", err)
	}
	return nil
}

func newWebURLValue(rt *moejs.Runtime, args []moejs.Value) (moejs.Value, error) {
	raw := webArgString(moejs.Arg(args, 0))
	base := ""
	if b := moejs.Arg(args, 1); !b.IsUndefined() && !b.IsNull() {
		base = webArgString(b)
	}
	state, err := parseWebURL(raw, base)
	if err != nil {
		return moejs.Null(), err
	}
	params, err := webParamsObject(rt, state)
	if err != nil {
		return moejs.Null(), err
	}
	origin := "null"
	if state.host != "" {
		origin = state.scheme + "://" + state.host
	}
	toString := moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, _ []moejs.Value) (moejs.Value, error) {
		return moejs.String(state.href()), nil
	})
	return rt.FromGo(map[string]any{
		"href":         state.href(),
		"origin":       origin,
		"protocol":     state.scheme + ":",
		"host":         state.host,
		"hostname":     state.hostname,
		"port":         state.port,
		"pathname":     state.path,
		"search":       state.search(),
		"hash":         webHash(state.fragment),
		"searchParams": params,
		"toString":     toString,
		"toJSON":       toString,
	})
}

func parseWebURL(raw, base string) (*webURLState, error) {
	var u *url.URL
	var err error
	if base != "" {
		baseURL, berr := url.Parse(base)
		if berr != nil || !baseURL.IsAbs() {
			return nil, fmt.Errorf("TypeError: Invalid base URL %q", base)
		}
		ref, rerr := url.Parse(raw)
		if rerr != nil {
			return nil, fmt.Errorf("TypeError: Invalid URL %q", raw)
		}
		u = baseURL.ResolveReference(ref)
	} else {
		u, err = url.Parse(raw)
		if err != nil {
			return nil, fmt.Errorf("TypeError: Invalid URL %q", raw)
		}
	}
	if !u.IsAbs() || u.Scheme == "" {
		return nil, fmt.Errorf("TypeError: Invalid URL %q", raw)
	}
	if (u.Scheme == "http" || u.Scheme == "https") && u.Host == "" {
		return nil, fmt.Errorf("TypeError: Invalid URL %q", raw)
	}
	path := u.EscapedPath()
	if path == "" && (u.Scheme == "http" || u.Scheme == "https") {
		path = "/"
	}
	return &webURLState{
		scheme:   u.Scheme,
		host:     u.Host,
		hostname: u.Hostname(),
		port:     u.Port(),
		path:     path,
		fragment: u.EscapedFragment(),
		pairs:    decodeWebPairs(u.RawQuery),
	}, nil
}

func (s *webURLState) href() string {
	if s.scheme == "" {
		return s.path
	}
	var b strings.Builder
	b.WriteString(s.scheme)
	b.WriteString("://")
	b.WriteString(s.host)
	b.WriteString(s.path)
	if q := encodeWebPairs(s.pairs); q != "" {
		b.WriteString("?")
		b.WriteString(q)
	}
	b.WriteString(webHash(s.fragment))
	return b.String()
}

func (s *webURLState) search() string {
	q := encodeWebPairs(s.pairs)
	if q == "" {
		return ""
	}
	return "?" + q
}

func webHash(fragment string) string {
	if fragment == "" {
		return ""
	}
	return "#" + fragment
}

func webArgString(v moejs.Value) string {
	if v.IsUndefined() || v.IsNull() {
		return ""
	}
	if v.IsString() {
		return v.AsString().GoString()
	}
	return v.String()
}

func decodeWebPairs(raw string) []webPair {
	if raw == "" {
		return nil
	}
	var out []webPair
	for _, part := range strings.Split(raw, "&") {
		if part == "" {
			continue
		}
		k, v, _ := strings.Cut(part, "=")
		dk, err := url.QueryUnescape(k)
		if err != nil {
			dk = k
		}
		dv, err := url.QueryUnescape(v)
		if err != nil {
			dv = v
		}
		out = append(out, webPair{key: dk, value: dv})
	}
	return out
}

func encodeWebPairs(pairs []webPair) string {
	if len(pairs) == 0 {
		return ""
	}
	parts := make([]string, len(pairs))
	for i, p := range pairs {
		parts[i] = webFormEscape(p.key) + "=" + webFormEscape(p.value)
	}
	return strings.Join(parts, "&")
}

// webFormEscape is the application/x-www-form-urlencoded encoder the WHATWG
// URLSearchParams serializer uses (space as '+', unreserved alnum and *-._ ).
func webFormEscape(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9',
			c == '*', c == '-', c == '.', c == '_':
			b.WriteByte(c)
		case c == ' ':
			b.WriteByte('+')
		default:
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&0x0f])
		}
	}
	return b.String()
}

func webParamsFromArg(rt *moejs.Runtime, v moejs.Value) (*webURLState, error) {
	s := &webURLState{}
	if v.IsUndefined() || v.IsNull() {
		return s, nil
	}
	if v.IsString() {
		s.pairs = decodeWebPairs(strings.TrimPrefix(v.AsString().GoString(), "?"))
		return s, nil
	}
	if v.IsObject() {
		gv, err := rt.ToGo(v)
		if err != nil {
			return nil, err
		}
		switch x := gv.(type) {
		case map[string]any:
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				s.pairs = append(s.pairs, webPair{key: k, value: webScalarString(x[k])})
			}
		case []any:
			for _, item := range x {
				pair, ok := item.([]any)
				if !ok || len(pair) < 2 {
					continue
				}
				s.pairs = append(s.pairs, webPair{key: webScalarString(pair[0]), value: webScalarString(pair[1])})
			}
		default:
			s.pairs = append(s.pairs, webPair{key: webScalarString(gv)})
		}
	}
	return s, nil
}

func webScalarString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	default:
		return fmt.Sprint(x)
	}
}

func webParamsObject(rt *moejs.Runtime, state *webURLState) (moejs.Value, error) {
	argString := func(args []moejs.Value, i int) string {
		return webArgString(moejs.Arg(args, i))
	}
	return rt.FromGo(map[string]any{
		"get": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
			name := argString(args, 0)
			for _, p := range state.pairs {
				if p.key == name {
					return moejs.String(p.value), nil
				}
			}
			return moejs.Null(), nil
		}),
		"getAll": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
			name := argString(args, 0)
			out := []any{}
			for _, p := range state.pairs {
				if p.key == name {
					out = append(out, p.value)
				}
			}
			return rt.FromGo(out)
		}),
		"has": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
			name := argString(args, 0)
			for _, p := range state.pairs {
				if p.key == name {
					return rt.FromGo(true)
				}
			}
			return rt.FromGo(false)
		}),
		"set": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
			name, value := argString(args, 0), argString(args, 1)
			next := make([]webPair, 0, len(state.pairs)+1)
			replaced := false
			for _, p := range state.pairs {
				if p.key != name {
					next = append(next, p)
					continue
				}
				if !replaced {
					next = append(next, webPair{key: name, value: value})
					replaced = true
				}
			}
			if !replaced {
				next = append(next, webPair{key: name, value: value})
			}
			state.pairs = next
			return moejs.Undefined(), nil
		}),
		"append": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
			state.pairs = append(state.pairs, webPair{key: argString(args, 0), value: argString(args, 1)})
			return moejs.Undefined(), nil
		}),
		"delete": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
			name := argString(args, 0)
			next := state.pairs[:0:0]
			for _, p := range state.pairs {
				if p.key != name {
					next = append(next, p)
				}
			}
			state.pairs = next
			return moejs.Undefined(), nil
		}),
		"sort": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, _ []moejs.Value) (moejs.Value, error) {
			sort.SliceStable(state.pairs, func(i, j int) bool { return state.pairs[i].key < state.pairs[j].key })
			return moejs.Undefined(), nil
		}),
		"toString": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, _ []moejs.Value) (moejs.Value, error) {
			return moejs.String(encodeWebPairs(state.pairs)), nil
		}),
		"keys": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, _ []moejs.Value) (moejs.Value, error) {
			out := make([]any, len(state.pairs))
			for i, p := range state.pairs {
				out[i] = p.key
			}
			return rt.FromGo(out)
		}),
		"values": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, _ []moejs.Value) (moejs.Value, error) {
			out := make([]any, len(state.pairs))
			for i, p := range state.pairs {
				out[i] = p.value
			}
			return rt.FromGo(out)
		}),
		"entries": moejs.NativeFunc(func(_ *moejs.Realm, _ moejs.Value, _ []moejs.Value) (moejs.Value, error) {
			out := make([]any, len(state.pairs))
			for i, p := range state.pairs {
				out[i] = []any{p.key, p.value}
			}
			return rt.FromGo(out)
		}),
		"size": len(state.pairs),
	})
}
