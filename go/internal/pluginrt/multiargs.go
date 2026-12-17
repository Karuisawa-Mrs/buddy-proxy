package pluginrt

import (
	"context"
	"encoding/json"

	"github.com/MoeForge/moejs"
)

// MultiArgs carries positional arguments for plugin hooks whose JS signature
// takes more than one argument (e.g. loginFlow.poll(host, ctx, ticket),
// loginFlow.submit(host, ctx, input), loginFlow.commit(host, ctx, session)).
// Host.Call keeps its single-argument value contract; CallMulti spreads a
// positional list into the JS function.
type MultiArgs []any

// CallMulti dispatches hook on pluginID with args spread as positional JS
// arguments and accountID bound to host.store/config, like CallForAccount.
func (h *Host) CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error) {
	return h.call(ctx, pluginID, accountID, hook, MultiArgs(args))
}

// multiArgValues converts positional Go values to JS values for rt.Call.
// A nil entry becomes JS null so hooks that resolve the bound host from a null
// first argument (hostArg) still work.
func (pr *pooledRuntime) multiArgValues(args MultiArgs) ([]moejs.Value, error) {
	vals := make([]moejs.Value, 0, len(args))
	for _, item := range args {
		if item == nil {
			vals = append(vals, moejs.Null())
			continue
		}
		b, err := json.Marshal(item)
		if err != nil {
			return nil, err
		}
		v, err := pr.rt.ParseJSON(b)
		if err != nil {
			return nil, err
		}
		vals = append(vals, v)
	}
	return vals, nil
}
