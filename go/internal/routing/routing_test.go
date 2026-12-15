// routing_test.go — A 档模块级契约测试（本包内，表驱动 t.Run）。
//
// 契约源（回指行号，以 TS 测试文件为准）:
//
//	ts-server/test/route/selector-three-axes.ts 三轴组合矩阵（主钉子源）
//	ts-server/lib/route/selection.ts            Order 三策略 select 语义、
//	                                            sessionTargetOrder（HRW rendezvous）
//	ts-server/lib/route/provider-selection/select.ts
//	                                            expiry_first 钩子链、未知策略报错
//	ts-server/lib/route/provider-selection/failure.ts
//	                                            FAILURE_KINDS 17 行 kind 表、
//	                                            classify 的 degradable 口径、
//	                                            isNoBalanceFailure（402/1008）
//
// 实现落位后对齐的 Go 形状（order.go / failure.go / routing.go）:
//   - Order 取值: OrderPriority / OrderFallback / OrderRendezvous /
//     OrderExpiry / OrderWeightedRR（保留未实现，Select 返 ErrNotImplemented）
//   - single 不是 Order 值：OrderPriority + 空 DegradeSet（routing.go 契约 4）
//   - DegradeSet 是 FailureKind 集合，预设 RootDegradeAll（根层全集，
//     唯 client-gone 不在内）/ PlatformAccountOnly（平台账号子集 7 kind）/
//     PlatformNoBalanceOnly（expiry 专用，只 no-balance）
//   - 错误靠 Fail(kind, err) / FailureError 打 FailureKind 标，
//     无标错误永不降级（TS unknown⇒degradable=false 的 Go 等价）
//   - AffinitySession + OrderRendezvous + 空 SessionKey ⇒ ErrEmptySessionKey，
//     且在任何候选运行之前；AffinityOff 时 rendezvous 退化为 priority 序
//
// 断言纪律（派单）：断言「应该发生什么」（谁被试了、谁接手、错原样出去），
// 不断言内部函数返回值当契约——Degrade 子集判定（kind 是否在预设集合里）
// 本身就是「换人不换人」的契约面（selector-three-axes.ts 头注明示），
// 那部分断言 kind+degradable 等于在断言换人行为。
package routing

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// ---------- 假上游错（对位 selector-three-axes.ts 的 statusError/codeError） ----------

// statusError 带上游状态码的假错（transport 把上游答复挂在错误上）。
type statusError struct {
	Status  int
	Message string
}

func (e *statusError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("upstream %d", e.Status)
}

// codeError 带平台业务码的假错（平台把自己的码写进 200 答复）。
type codeError struct {
	Code    any
	Status  int
	Message string
}

func (e *codeError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("business %v", e.Code)
}

// errClientGoneSentinel 是被打 client-gone 标的底层错：断言时用 errors.Is
// 穿过 FailureError.Unwrap 到达它（原错原样出去不断链）。
var errClientGoneSentinel = errors.New("client gone")

// tagged 把底层错打上 kind 标（平台 classifier 的 Go 等价动作）。
func tagged(kind FailureKind, err error) error { return Fail(kind, err) }

// ---------- 候选与试跑记录（对位 cand()） ----------

type outcome struct {
	id     string
	weight int
	err    error // nil = 成功（run 返回 "answer from <id>"）
}

func runMap(outs []outcome) (map[string]func(Candidate) (string, error), *[]string) {
	tried := &[]string{}
	m := map[string]func(Candidate) (string, error){}
	for _, o := range outs {
		o := o
		m[o.id] = func(Candidate) (string, error) {
			*tried = append(*tried, o.id)
			if o.err != nil {
				return "", o.err
			}
			return "answer from " + o.id, nil
		}
	}
	return m, tried
}

func runner(m map[string]func(Candidate) (string, error)) func(Candidate) (string, error) {
	return func(c Candidate) (string, error) {
		fn, ok := m[c.ID]
		if !ok {
			return "", fmt.Errorf("no such candidate %s", c.ID)
		}
		return fn(c)
	}
}

func cands(outs ...outcome) []Candidate {
	out := []Candidate{}
	for _, o := range outs {
		out = append(out, Candidate{ID: o.id, Weight: o.weight})
	}
	return out
}

func joinTried(tried []string) string { return strings.Join(tried, ",") }

// ---------- Order 轴：single(priority+空Degrade) 只试最重、fallback 权重序 ----------
// （回指 selector-three-axes.ts 前两节 + routing.go 契约 4）

func TestOrderPriorityFallbackSingle(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "single_only_heaviest_tried",
			run: func(t *testing.T) {
				// single = OrderPriority + 空 Degrade：只试最重的，成功即回。
				m, tried := runMap([]outcome{{"light", 1, nil}, {"heavy", 9, nil}, {"mid", 5, nil}})
				v, err := Select(cands(outcome{"light", 1, nil}, outcome{"heavy", 9, nil}, outcome{"mid", 5, nil}),
					Selector{Order: OrderPriority}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if joinTried(*tried) != "heavy" || v != "answer from heavy" {
					t.Fatalf("single 只试权重最大的 heavy: tried=%v v=%q", *tried, v)
				}
			},
		},
		{
			name: "single_failure_is_failure_no_next_try",
			run: func(t *testing.T) {
				boom := tagged(FailureServer, errors.New("heavy is down"))
				m, tried := runMap([]outcome{{"heavy", 9, boom}, {"light", 1, nil}})
				_, err := Select(cands(outcome{"heavy", 9, boom}, outcome{"light", 1, nil}),
					Selector{Order: OrderPriority}, runner(m))
				if !errors.Is(err, boom) {
					t.Fatalf("single 的失败错原样出去: %v", err)
				}
				if joinTried(*tried) != "heavy" {
					t.Fatalf("single 不试下一个: tried=%v", *tried)
				}
			},
		},
		{
			name: "heaviest_helper_picks_stable_max",
			run: func(t *testing.T) {
				// 导出面 Heaviest（single 组合的取材口）：取最重、同重取先位。
				got, ok := Heaviest([]Candidate{
					{ID: "a", Weight: 5}, {ID: "b", Weight: 9}, {ID: "c", Weight: 9},
				})
				if !ok || got.ID != "b" {
					t.Fatalf("Heaviest 应取同重先位的 b: %+v ok=%v", got, ok)
				}
				if _, ok := Heaviest(nil); ok {
					t.Fatalf("空名单 Heaviest 应 ok=false")
				}
			},
		},
		{
			name: "fallback_weight_order_first_success_wins",
			run: func(t *testing.T) {
				m, tried := runMap([]outcome{{"a", 1, nil}, {"b", 9, nil}, {"c", 5, nil}})
				v, err := Select(cands(outcome{"a", 1, nil}, outcome{"b", 9, nil}, outcome{"c", 5, nil}),
					Selector{Order: OrderFallback}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if joinTried(*tried) != "b" || v != "answer from b" {
					t.Fatalf("fallback 先试最重的 b: tried=%v v=%q", *tried, v)
				}
			},
		},
		{
			name: "fallback_all_degradable_walks_weight_order",
			run: func(t *testing.T) {
				down := func(msg string) error { return tagged(FailureServer, &statusError{Status: 503, Message: msg}) }
				m, tried := runMap([]outcome{
					{"b", 9, down("b down")}, {"c", 5, down("c down")}, {"a", 1, nil},
				})
				v, err := Select(cands(outcome{"b", 9, nil}, outcome{"c", 5, nil}, outcome{"a", 1, nil}),
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if got := joinTried(*tried); got != "b,c,a" || v != "answer from a" {
					t.Fatalf("按权重序一路试到 a: tried=%s v=%q", got, v)
				}
			},
		},
		{
			name: "fallback_equal_weight_keeps_input_order",
			run: func(t *testing.T) {
				// byWeight 稳定性：同权重保持传入次序（selection.ts byWeight）。
				down := tagged(FailureServer, errors.New("x down"))
				m, tried := runMap([]outcome{{"x", 5, down}, {"y", 5, nil}})
				_, err := Select(cands(outcome{"x", 5, down}, outcome{"y", 5, nil}),
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if got := joinTried(*tried); got != "x,y" {
					t.Fatalf("同权重保持传入次序: tried=%s", got)
				}
			},
		},
		{
			name: "fallback_last_error_thrown_when_all_fail",
			run: func(t *testing.T) {
				e1 := tagged(FailureRequest, errors.New("first says no"))
				e2 := tagged(FailureRequest, errors.New("second also no"))
				m, tried := runMap([]outcome{{"first", 9, e1}, {"second", 5, e2}})
				_, err := Select(cands(outcome{"first", 9, e1}, outcome{"second", 5, e2}),
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, runner(m))
				if !errors.Is(err, e2) {
					t.Fatalf("应抛最后一个错（原样）: %v tried=%v", err, *tried)
				}
				if joinTried(*tried) != "first,second" {
					t.Fatalf("两个都被试了: %v", *tried)
				}
			},
		},
		{
			name: "single_degradable_error_still_no_second_try",
			run: func(t *testing.T) {
				// three-axes「single 下 Degrade 不生效」: 402 在平台层可降级，
				// 但 single（priority+空集）不换人——运营选择不是错误性质。
				// Go 组合口径（routing.go 契约 4）: priority + 空 DegradeSet。
				e402 := tagged(FailureNoBalance, &statusError{Status: 402})
				// 空 Degrade + priority：402 也不换。
				m2, tried2 := runMap([]outcome{{"acct-1", 1, e402}, {"acct-2", 1, nil}})
				_, err2 := Select(cands(outcome{"acct-1", 1, e402}, outcome{"acct-2", 1, nil}),
					Selector{Order: OrderPriority}, runner(m2))
				if err2 == nil || joinTried(*tried2) != "acct-1" {
					t.Fatalf("single×可降级错仍只试一个: tried=%v err=%v", *tried2, err2)
				}
			},
		},
		{
			name: "fallback_degradable_error_moves_on",
			run: func(t *testing.T) {
				// 同一个 402 在 fallback+平台子集下换人（与 single 对照）。
				e402 := tagged(FailureNoBalance, &statusError{Status: 402})
				m, tried := runMap([]outcome{{"acct-1", 1, e402}, {"acct-2", 1, nil}})
				v, err := Select(cands(outcome{"acct-1", 1, e402}, outcome{"acct-2", 1, nil}),
					Selector{Order: OrderFallback, Degrade: PlatformAccountOnly}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if got := joinTried(*tried); got != "acct-1,acct-2" || v != "answer from acct-2" {
					t.Fatalf("fallback×402 换人接手: tried=%s v=%q", got, v)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- Affinity 轴：rendezvous 会话亲和 + 空键报错（回指 sessionTargetOrder 节） ----------

func TestAffinityRendezvous(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "balance_same_session_same_order_regardless_input_order",
			run: func(t *testing.T) {
				// sessionTargetOrder 的核心可观察性质：同一会话乱序输入算出的
				// 顺序一致（粘性）。不钉具体哈希分数（实现细节），只钉
				// 「全体正权重排列 + 输入序无关」（three-axes 同口径）。
				first := rendezvousOrderForTest([]Candidate{
					{ID: "up-0", Weight: 5}, {ID: "up-1", Weight: 3}, {ID: "up-2", Weight: 2},
				}, "sess-affinity-1")
				again := rendezvousOrderForTest([]Candidate{
					{ID: "up-2", Weight: 2}, {ID: "up-1", Weight: 3}, {ID: "up-0", Weight: 5},
				}, "sess-affinity-1")
				if strings.Join(first, ",") != strings.Join(again, ",") {
					t.Fatalf("同会话乱序输入顺序应一致: %v vs %v", first, again)
				}
				if len(first) != 3 {
					t.Fatalf("应是全部正权重排列: %v", first)
				}
			},
		},
		{
			name: "balance_first_failure_lands_on_deterministic_second",
			run: func(t *testing.T) {
				// three-axes：首目标必败时每次失败都落同一个次选（10 次一致）。
				// Go 口径：TS balance select 无 degradable（每错必走），
				// 这里等价为 Degrade=RootDegradeAll + 已打标错误。
				landings := map[string]bool{}
				for round := 0; round < 10; round++ {
					ordered := rendezvousOrderForTest([]Candidate{
						{ID: "up-0", Weight: 5}, {ID: "up-1", Weight: 3}, {ID: "up-2", Weight: 2},
					}, "sess-affinity-2")
					outs := []outcome{}
					for i, id := range ordered {
						if i == 0 {
							outs = append(outs, outcome{id, 1, tagged(FailureServer, errors.New("first down"))})
						} else {
							outs = append(outs, outcome{id, 1, nil})
						}
					}
					m, tried := runMap(outs)
					weights := map[string]int{"up-0": 5, "up-1": 3, "up-2": 2}
					candsIn := []Candidate{}
					for _, id := range ordered {
						candsIn = append(candsIn, Candidate{ID: id, Weight: weights[id]})
					}
					v, err := Select(candsIn, Selector{
						Order:      OrderRendezvous,
						Degrade:    RootDegradeAll,
						Affinity:   AffinitySession,
						SessionKey: "sess-affinity-2",
					}, runner(m))
					if err != nil {
						t.Fatalf("round %d err: %v (tried=%v)", round, err, *tried)
					}
					landings[strings.Join(*tried, ">")] = true
					if v != "answer from "+ordered[1] {
						t.Fatalf("round %d 应落次选 %s: v=%q tried=%v", round, ordered[1], v, *tried)
					}
					if strings.Join(*tried, ">") != ordered[0]+">"+ordered[1] {
						t.Fatalf("降级链应是 rendezvous 前二: tried=%v ordered=%v", *tried, ordered)
					}
				}
				if len(landings) != 1 {
					t.Fatalf("10 次降级链应完全一致: %v", landings)
				}
			},
		},
		{
			name: "balance_zero_and_negative_weight_excluded",
			run: func(t *testing.T) {
				// selection.ts sessionTargetOrder: weight<=0 不进顺序（不是排最后碰运气）。
				order := rendezvousOrderForTest([]Candidate{
					{ID: "live", Weight: 5}, {ID: "dead", Weight: 0}, {ID: "neg", Weight: -2},
				}, "sess-affinity-3")
				if strings.Join(order, ",") != "live" {
					t.Fatalf("weight<=0 不在 balance 顺序里: %v", order)
				}
			},
		},
		{
			name: "balance_empty_session_key_errors_before_any_run",
			run: func(t *testing.T) {
				// AffinitySession + 空键 → ErrEmptySessionKey（three-axes
				// 「400 在任何上游调用之前」）：一个候选都不许被试。
				m, tried := runMap([]outcome{{"up-0", 5, nil}, {"up-1", 3, nil}})
				_, err := Select(cands(outcome{"up-0", 5, nil}, outcome{"up-1", 3, nil}), Selector{
					Order:      OrderRendezvous,
					Affinity:   AffinitySession,
					SessionKey: "",
				}, runner(m))
				if !errors.Is(err, ErrEmptySessionKey) {
					t.Fatalf("空键 balance 应 ErrEmptySessionKey: %v", err)
				}
				if len(*tried) != 0 {
					t.Fatalf("空键时不许试任何上游: tried=%v", *tried)
				}
			},
		},
		{
			name: "rendezvous_affinity_off_degrades_to_priority_no_error",
			run: func(t *testing.T) {
				// AffinityOff 时 rendezvous 退化为 priority 序（routing.go 契约 3）：
				// 空键不是错，权重序生效——与 Session 模式的硬拒相对照。
				m, tried := runMap([]outcome{{"light", 1, nil}, {"heavy", 9, nil}})
				v, err := Select(cands(outcome{"light", 1, nil}, outcome{"heavy", 9, nil}), Selector{
					Order:      OrderRendezvous,
					Affinity:   AffinityOff,
					SessionKey: "",
				}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if joinTried(*tried) != "heavy" || v != "answer from heavy" {
					t.Fatalf("off+空键应走 priority 序（最重先试）: tried=%v v=%q", *tried, v)
				}
			},
		},
		{
			name: "balance_does_not_resort_by_weight",
			run: func(t *testing.T) {
				// selection.ts: balance 按 rendezvous 序试（重排会把份额变优先级）。
				// 若实现对 rendezvous 再 byWeight 排序，首试必变重目标——本条会红。
				order := rendezvousOrderForTest([]Candidate{
					{ID: "light", Weight: 1}, {ID: "heavy", Weight: 100},
				}, "sess-balance-noresort")
				first := order[0]
				outs := []outcome{{"light", 1, nil}, {"heavy", 100, nil}}
				m, tried := runMap(outs)
				v, err := Select(cands(outs...), Selector{
					Order:      OrderRendezvous,
					Affinity:   AffinitySession,
					SessionKey: "sess-balance-noresort",
				}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if joinTried(*tried) != first || v != "answer from "+first {
					t.Fatalf("balance 首试应是 rendezvous 首位 %s（不是权重最大）: tried=%v v=%q", first, *tried, v)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// rendezvousOrderForTest 走 Select 公开面取试序：全部候选必败（已打标）时
// tried 链即 rendezvous 顺序（Degrade=RootDegradeAll 走完全部）。
func rendezvousOrderForTest(cs []Candidate, key string) []string {
	outs := []outcome{}
	for _, c := range cs {
		outs = append(outs, outcome{c.ID, c.Weight, tagged(FailureServer, fmt.Errorf("down %s", c.ID))})
	}
	m, tried := runMap(outs)
	_, _ = Select(cs, Selector{
		Order:      OrderRendezvous,
		Degrade:    RootDegradeAll,
		Affinity:   AffinitySession,
		SessionKey: key,
	}, runner(m))
	return *tried
}

// ---------- Degrade 子集判定：根全集 vs 平台子集（failure.go 预设 + 17 行表） ----------

func TestDegradePresetsSubsets(t *testing.T) {
	// failure.ts FAILURE_KINDS 17 行表的 Go 落点：10 个 dispatch kind 中
	// 平台子集 PlatformAccountOnly 收 7 个（degradable=true），根全集
	// RootDegradeAll 收 9 个（唯 client-gone 除外）。逐 kind 断言
	// 「在不在集里」——这就是换人不换人的契约面本身。
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "platform_subset_is_exactly_seven_kinds",
			run: func(t *testing.T) {
				want := map[FailureKind]bool{
					FailureQuota: true, FailureRateLimit: true, FailureNoBalance: true,
					FailureCredential: true, FailureNetwork: true, FailureServer: true,
					FailureTimeout: true,
					// 不在集内（换账号一样错/没有调用方）:
					FailureRequest: false, FailureRegion: false, FailureClientGone: false,
				}
				for _, k := range AllFailureKinds {
					if got := PlatformAccountOnly.Contains(k); got != want[k] {
						t.Errorf("PlatformAccountOnly.Contains(%s)=%v want %v", k, got, want[k])
					}
				}
				if len(AllFailureKinds) != 10 {
					t.Errorf("AllFailureKinds 应 10 个 dispatch kind: %d", len(AllFailureKinds))
				}
			},
		},
		{
			name: "root_all_except_client_gone",
			run: func(t *testing.T) {
				for _, k := range AllFailureKinds {
					want := k != FailureClientGone
					if got := RootDegradeAll.Contains(k); got != want {
						t.Errorf("RootDegradeAll.Contains(%s)=%v want %v", k, got, want)
					}
				}
			},
		},
		{
			name: "expiry_preset_only_no_balance",
			run: func(t *testing.T) {
				for _, k := range AllFailureKinds {
					want := k == FailureNoBalance
					if got := PlatformNoBalanceOnly.Contains(k); got != want {
						t.Errorf("PlatformNoBalanceOnly.Contains(%s)=%v want %v", k, got, want)
					}
				}
			},
		},
		{
			name: "empty_set_degrades_nothing",
			run: func(t *testing.T) {
				// 零值集（故意）：任何 kind 都不降级——「忘给预设」不会静默放宽。
				var empty DegradeSet
				for _, k := range AllFailureKinds {
					if empty.Contains(k) {
						t.Errorf("空集不应含 %s", k)
					}
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

func TestDegradeKindTable17Rows(t *testing.T) {
	// failure.ts 的 17 行表逐行落到 Go kind，断言平台子集下的换人行为。
	// Go 引擎不做 status→kind 分类（平台 classifier 打标，见 routing.go），
	// 所以每行先以 TS 表的 kind 打标、再断言该 kind 在子集里的去留——
	// TS 表的分类正确性在 TS 侧已钉（selector-three-axes.ts），
	// 这里钉 Go 预设与 TS 表逐行一致（子集判定不许漂）。
	type row struct {
		name       string
		underlying error
		kind       FailureKind
		degradable bool // TS classify 的 degradable
	}
	rows := []row{
		{"quota（业务码 1008）", &codeError{Code: 1008, Status: 200}, FailureQuota, true},
		{"quota（业务码 2053）", &codeError{Code: 2053, Status: 200}, FailureQuota, true},
		{"rate-limit（429）", &statusError{Status: 429}, FailureRateLimit, true},
		{"rate-limit（业务码 1002）", &codeError{Code: 1002, Status: 200}, FailureRateLimit, true},
		{"no-balance（402）", &statusError{Status: 402}, FailureNoBalance, true},
		{"no-balance（命名码 insufficient_balance）", &codeError{Code: "insufficient_balance", Status: 200}, FailureNoBalance, true},
		{"credential（401）", &statusError{Status: 401}, FailureCredential, true},
		{"credential（403 非区域）", &statusError{Status: 403}, FailureCredential, true},
		{"credential（业务码 1004）", &codeError{Code: 1004, Status: 200}, FailureCredential, true},
		{"request（400）", &statusError{Status: 400}, FailureRequest, false},
		{"request（404）", &statusError{Status: 404}, FailureRequest, false},
		{"request（业务码 2013）", &codeError{Code: 2013, Status: 200}, FailureRequest, false},
		{"request（命名码 invalid_request_error）", &codeError{Code: "invalid_request_error", Status: 200}, FailureRequest, false},
		{"server（500）", &statusError{Status: 500}, FailureServer, true},
		{"server（503）", &statusError{Status: 503}, FailureServer, true},
		{"region（403 正文点名区域）", &statusError{Status: 403, Message: "RegionError: not available in your country"}, FailureRegion, false},
		{"timeout（408）", &statusError{Status: 408}, FailureTimeout, true},
	}
	for i, r := range rows {
		r := r
		verdict := "stays"
		if r.degradable {
			verdict = "moves-on"
		}
		t.Run(fmt.Sprintf("row%02d_%s_%s", i+1, r.kind, verdict), func(t *testing.T) {
			// 子集判定面：kind 在子集里 ⇔ TS degradable=true。
			if got := PlatformAccountOnly.Contains(r.kind); got != r.degradable {
				t.Fatalf("子集判定漂了: kind=%s Contains=%v TS degradable=%v（err=%v）", r.kind, got, r.degradable, r.underlying)
			}
			// 行为面：打标后 Select 是否换人。
			err := tagged(r.kind, r.underlying)
			m, tried := runMap([]outcome{{"acct-1", 1, err}, {"acct-2", 1, nil}})
			v, serr := Select(cands(outcome{"acct-1", 1, err}, outcome{"acct-2", 1, nil}),
				Selector{Order: OrderFallback, Degrade: PlatformAccountOnly}, runner(m))
			if r.degradable {
				if serr != nil || joinTried(*tried) != "acct-1,acct-2" || v != "answer from acct-2" {
					t.Fatalf("kind=%s 应换人: tried=%v v=%q err=%v row=%s", r.kind, *tried, v, serr, r.name)
				}
			} else {
				if serr == nil || joinTried(*tried) != "acct-1" {
					t.Fatalf("kind=%s 不应换人: tried=%v err=%v row=%s", r.kind, *tried, serr, r.name)
				}
			}
		})
	}
}

func TestDegradeRootVsPlatformSubset(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "same_400_root_moves_platform_stays",
			run: func(t *testing.T) {
				// three-axes「两级各判各的轴」: 同一个 request 类错误，
				// 根层（RootDegradeAll）换目标、平台层（子集）不换账号。
				bad := tagged(FailureRequest, &statusError{Status: 400, Message: "参数错原文"})
				m1, tried1 := runMap([]outcome{{"up-A", 9, bad}, {"up-B", 5, nil}})
				v, err := Select(cands(outcome{"up-A", 9, bad}, outcome{"up-B", 5, nil}),
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, runner(m1))
				if err != nil || joinTried(*tried1) != "up-A,up-B" || v != "answer from up-B" {
					t.Fatalf("根层 request 应换目标: tried=%v v=%q err=%v", *tried1, v, err)
				}
				m2, tried2 := runMap([]outcome{{"acct-1", 1, bad}, {"acct-2", 1, nil}})
				_, err2 := Select(cands(outcome{"acct-1", 1, bad}, outcome{"acct-2", 1, nil}),
					Selector{Order: OrderFallback, Degrade: PlatformAccountOnly}, runner(m2))
				if err2 == nil || joinTried(*tried2) != "acct-1" {
					t.Fatalf("平台层 request 不应换账号: tried=%v err=%v", *tried2, err2)
				}
			},
		},
		{
			name: "quota_ratelimit_nobalance_credential_all_move_platform",
			run: func(t *testing.T) {
				// three-axes「quota/rate-limit/no-balance/credential 都换人」四行
				// （kind 表已逐行钉，这里钉组合面四类齐换）。
				for _, tc := range []struct {
					name string
					kind FailureKind
					err  error
				}{
					{"quota 1008", FailureQuota, &codeError{Code: 1008, Status: 200}},
					{"rate-limit 429", FailureRateLimit, &statusError{Status: 429}},
					{"no-balance 402", FailureNoBalance, &statusError{Status: 402}},
					{"credential 401", FailureCredential, &statusError{Status: 401}},
				} {
					err := tagged(tc.kind, tc.err)
					m, tried := runMap([]outcome{{"acct-1", 1, err}, {"acct-2", 1, nil}})
					v, serr := Select(cands(outcome{"acct-1", 1, err}, outcome{"acct-2", 1, nil}),
						Selector{Order: OrderFallback, Degrade: PlatformAccountOnly}, runner(m))
					if serr != nil || joinTried(*tried) != "acct-1,acct-2" || v != "answer from acct-2" {
						t.Fatalf("%s 应换人: tried=%v v=%q err=%v", tc.name, *tried, v, serr)
					}
				}
			},
		},
		{
			name: "client_gone_never_modules_even_root",
			run: func(t *testing.T) {
				// aggregate.ts 根层判定式 !(client-gone) && !resend：
				// RootDegradeAll 唯独不含 client-gone——第二个目标不被试。
				err := tagged(FailureClientGone, errClientGoneSentinel)
				m, tried := runMap([]outcome{{"first", 9, err}, {"second", 5, nil}})
				_, serr := Select(cands(outcome{"first", 9, err}, outcome{"second", 5, nil}),
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, runner(m))
				if joinTried(*tried) != "first" {
					t.Fatalf("client-gone 不应换目标: tried=%v err=%v", *tried, serr)
				}
				if !errors.Is(serr, errClientGoneSentinel) {
					t.Fatalf("client-gone 原错应出去（穿透 Unwrap）: %v", serr)
				}
			},
		},
		{
			name: "client_gone_never_moves_platform",
			run: func(t *testing.T) {
				err := tagged(FailureClientGone, errClientGoneSentinel)
				m, tried := runMap([]outcome{{"acct-1", 1, err}, {"acct-2", 1, nil}})
				_, serr := Select(cands(outcome{"acct-1", 1, err}, outcome{"acct-2", 1, nil}),
					Selector{Order: OrderFallback, Degrade: PlatformAccountOnly}, runner(m))
				if joinTried(*tried) != "acct-1" || !errors.Is(serr, errClientGoneSentinel) {
					t.Fatalf("平台层 client-gone 也不换人: tried=%v err=%v", *tried, serr)
				}
			},
		},
		{
			name: "untagged_error_root_degrades_platform_stays",
			run: func(t *testing.T) {
				// TS 双级语义（selection.ts:133 根层无 degradable 时每错换人；
				// provider-selection/failure.ts:85 unknown=>false 平台层不换人）。
				// Go 等价：无标错误在 RootDegradeAll 下降级，在 PlatformAccountOnly
				// 下原样抛出不换人；契约 routing.go 条 1。
				plain := errors.New("untagged boom")
				m1, tried1 := runMap([]outcome{{"first", 9, plain}, {"second", 5, nil}})
				_, err := Select(cands(outcome{"first", 9, plain}, outcome{"second", 5, nil}),
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, runner(m1))
				if err != nil || joinTried(*tried1) != "first,second" {
					t.Fatalf("无标错误根层应换人: tried=%v err=%v", *tried1, err)
				}
				m2, tried2 := runMap([]outcome{{"first", 9, plain}, {"second", 5, nil}})
				_, err = Select(cands(outcome{"first", 9, plain}, outcome{"second", 5, nil}),
					Selector{Order: OrderFallback, Degrade: PlatformAccountOnly}, runner(m2))
				if joinTried(*tried2) != "first" || !errors.Is(err, plain) {
					t.Fatalf("无标错误平台层不换人: tried=%v err=%v", *tried2, err)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- expiry_first：只在 no-balance 时换人 + 重排 + 已试不重试（KeyProvider 面） ----------

func TestExpiryFirstAxis(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "expiry_402_moves_on",
			run: func(t *testing.T) {
				e402 := tagged(FailureNoBalance, &statusError{Status: 402, Message: "没钱了"})
				m, tried := runMap([]outcome{{"acct-1", 1, e402}, {"acct-2", 1, nil}})
				v, err := Select(cands(outcome{"acct-1", 1, e402}, outcome{"acct-2", 1, nil}),
					Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly}, runner(m))
				if err != nil || joinTried(*tried) != "acct-1,acct-2" || v != "answer from acct-2" {
					t.Fatalf("402 → 换下一个: tried=%v v=%q err=%v", *tried, v, err)
				}
			},
		},
		{
			name: "expiry_code1008_moves_on_same_as_402",
			run: func(t *testing.T) {
				// isNoBalanceFailure 两种说法一致：402 与业务码 1008 都打 no-balance 标。
				e := tagged(FailureNoBalance, &codeError{Code: 1008, Status: 200, Message: "余额不足"})
				m, tried := runMap([]outcome{{"acct-1", 1, e}, {"acct-2", 1, nil}})
				v, err := Select(cands(outcome{"acct-1", 1, e}, outcome{"acct-2", 1, nil}),
					Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly}, runner(m))
				if err != nil || joinTried(*tried) != "acct-1,acct-2" || v != "answer from acct-2" {
					t.Fatalf("1008 → 换人: tried=%v v=%q err=%v", *tried, v, err)
				}
			},
		},
		{
			name: "expiry_non_nobalance_errors_stay",
			run: func(t *testing.T) {
				// three-axes: 429/400/500/401 在 expiry_first 下不换人、原错出去
				// （它们在平台子集里可降级，但 expiry 只认 no-balance）。
				for _, tc := range []struct {
					name string
					kind FailureKind
					err  error
				}{
					{"429 限流", FailureRateLimit, &statusError{Status: 429}},
					{"400 请求错", FailureRequest, &statusError{Status: 400}},
					{"500 上游错", FailureServer, &statusError{Status: 500}},
					{"401 凭据错", FailureCredential, &statusError{Status: 401}},
				} {
					err := tagged(tc.kind, tc.err)
					m, tried := runMap([]outcome{{"acct-1", 1, err}, {"acct-2", 1, nil}})
					_, serr := Select(cands(outcome{"acct-1", 1, err}, outcome{"acct-2", 1, nil}),
						Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly}, runner(m))
					if joinTried(*tried) != "acct-1" || !errors.Is(serr, err) {
						t.Fatalf("%s → 不换人（只试第一个、原错出去）: tried=%v err=%v", tc.name, *tried, serr)
					}
				}
			},
		},
		{
			name: "expiry_reorders_by_key_unknown_key_not_excluded",
			run: func(t *testing.T) {
				// KeyProvider 面（orderByBalance 的 Go 对应物）: 键小先上
				// （到期早先上）；读不到键（ok=false）≠ 没钱，不许排除出名单，
				// 但排在所有可读键之后（order.go expiryNext 口径）。
				//
				// 钉法（只钉选路结果）: 全部 402 必败时 tried 链即 expiry 序:
				// early(3000) → late(9000) → unknown（不缺席、垫底）。
				keys := map[string]float64{"acct-late": 9000, "acct-early": 3000}
				kp := func(c Candidate) (float64, bool) {
					k, ok := keys[c.ID]
					return k, ok
				}
				down := tagged(FailureNoBalance, &statusError{Status: 402, Message: "没钱"})
				m, tried := runMap([]outcome{
					{"acct-late", 1, down}, {"acct-early", 1, down}, {"acct-unknown", 1, down},
				})
				_, _ = Select(cands(
					outcome{"acct-late", 1, down}, outcome{"acct-early", 1, down}, outcome{"acct-unknown", 1, down}),
					Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly, KeyProvider: kp}, runner(m))
				got := *tried
				if len(got) != 3 {
					t.Fatalf("读不到键不排除（名单完整）: tried=%v", got)
				}
				if got[0] != "acct-early" {
					t.Fatalf("到期早的先上: tried=%v", got)
				}
				if got[2] != "acct-unknown" {
					t.Fatalf("读不到键的排在有键组之后: tried=%v", got)
				}
			},
		},
		{
			name: "expiry_tried_list_not_retried",
			run: func(t *testing.T) {
				// select.ts expiry_first 的 tried 名单：已试过的账号不重试，
				// 名单走完抛最后一个错（不死循环、不重复扣费）。
				down1 := tagged(FailureNoBalance, &statusError{Status: 402, Message: "acct-1 没钱"})
				down2 := tagged(FailureNoBalance, &statusError{Status: 402, Message: "acct-2 也没钱"})
				m, tried := runMap([]outcome{{"acct-1", 1, down1}, {"acct-2", 1, down2}})
				_, err := Select(cands(outcome{"acct-1", 1, down1}, outcome{"acct-2", 1, down2}),
					Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly}, runner(m))
				if len(*tried) != 2 || (*tried)[0] == (*tried)[1] {
					t.Fatalf("已试名单不重试: tried=%v", *tried)
				}
				if !errors.Is(err, down2) {
					t.Fatalf("名单走完抛最后一个错: %v", err)
				}
			},
		},
		{
			name: "expiry_quota_kind_not_nobalance_stays",
			run: func(t *testing.T) {
				// 窄口径钉子：2053（积分不足）是 quota 类、不是 no-balance——
				// expiry 预设只认 FailureNoBalance，它不换人。
				// （若实现把 quota 也并进 expiry 预设，本条会红。）
				e := tagged(FailureQuota, &codeError{Code: 2053, Status: 200, Message: "积分不足"})
				m, tried := runMap([]outcome{{"acct-1", 1, e}, {"acct-2", 1, nil}})
				_, err := Select(cands(outcome{"acct-1", 1, e}, outcome{"acct-2", 1, nil}),
					Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly}, runner(m))
				if joinTried(*tried) != "acct-1" || err == nil {
					t.Fatalf("quota 不是 expiry 的 no-balance 口径，不应换人: tried=%v err=%v", *tried, err)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- 组合矩阵 + 防呆（three-axes 三轴组合节） ----------

func TestThreeAxesCombinations(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "root_fallback_x_platform_expiry_no_money_changes_account_not_target",
			run: func(t *testing.T) {
				// three-axes: 根层 fallback × 平台层 expiry_first ——
				// 根层第一个目标内 expiry 换账号成功，根层不换目标。
				tried := []string{}
				inner := func(c Candidate) (string, error) {
					switch c.ID {
					case "up-A":
						tried = append(tried, "up-A")
						e402 := tagged(FailureNoBalance, &statusError{Status: 402})
						em := map[string]func(Candidate) (string, error){
							"a1": func(Candidate) (string, error) { tried = append(tried, "a1"); return "", e402 },
							"a2": func(Candidate) (string, error) { tried = append(tried, "a2"); return "answer from a2", nil },
						}
						return Select([]Candidate{{ID: "a1", Weight: 1}, {ID: "a2", Weight: 1}},
							Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly}, runner(em))
					case "up-B":
						tried = append(tried, "up-B")
						return "answer from up-B", nil
					}
					return "", fmt.Errorf("?")
				}
				v, err := Select([]Candidate{{ID: "up-A", Weight: 9}, {ID: "up-B", Weight: 5}},
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, inner)
				if err != nil || strings.Join(tried, ",") != "up-A,a1,a2" || v != "answer from a2" {
					t.Fatalf("平台层换账号成功根层不换目标: tried=%v v=%q err=%v", tried, v, err)
				}
			},
		},
		{
			name: "root_fallback_x_platform_expiry_request_error_root_moves",
			run: func(t *testing.T) {
				// 平台层第一个账号 request 类（expiry 不换人、原错冒泡）→ 根层换目标。
				tried := []string{}
				bad := tagged(FailureRequest, &statusError{Status: 400, Message: "参数错"})
				inner := func(c Candidate) (string, error) {
					switch c.ID {
					case "up-A":
						tried = append(tried, "up-A")
						em := map[string]func(Candidate) (string, error){
							"a1": func(Candidate) (string, error) { tried = append(tried, "a1"); return "", bad },
							"a2": func(Candidate) (string, error) { tried = append(tried, "a2"); return "answer from a2", nil },
						}
						return Select([]Candidate{{ID: "a1", Weight: 1}, {ID: "a2", Weight: 1}},
							Selector{Order: OrderExpiry, Degrade: PlatformNoBalanceOnly}, runner(em))
					case "up-B":
						tried = append(tried, "up-B")
						return "answer from up-B", nil
					}
					return "", fmt.Errorf("?")
				}
				v, err := Select([]Candidate{{ID: "up-A", Weight: 9}, {ID: "up-B", Weight: 5}},
					Selector{Order: OrderFallback, Degrade: RootDegradeAll}, inner)
				if err != nil || strings.Join(tried, ",") != "up-A,a1,up-B" || v != "answer from up-B" {
					t.Fatalf("平台层不换人根层换目标（两层各归各位）: tried=%v v=%q err=%v", tried, v, err)
				}
			},
		},
		{
			name: "unknown_order_errors_not_silent_fallback",
			run: func(t *testing.T) {
				// three-axes「不认识的策略不静默降级」: 未知 Order 返
				// ErrUnknownOrder，一个候选都不试。
				m, tried := runMap([]outcome{{"only", 1, nil}})
				_, err := Select(cands(outcome{"only", 1, nil}),
					Selector{Order: Order("balancee")}, runner(m))
				if !errors.Is(err, ErrUnknownOrder) {
					t.Fatalf("未知 Order 应 ErrUnknownOrder: %v", err)
				}
				if len(*tried) != 0 {
					t.Fatalf("未知 Order 不许试任何候选: %v", *tried)
				}
			},
		},
		{
			name: "empty_order_zero_value_rejected",
			run: func(t *testing.T) {
				// 零值 Order（""）不是合法序：不许静默变 priority（order.go 明示）。
				m, tried := runMap([]outcome{{"only", 1, nil}})
				_, err := Select(cands(outcome{"only", 1, nil}), Selector{}, runner(m))
				if !errors.Is(err, ErrUnknownOrder) {
					t.Fatalf("零值 Order 应 ErrUnknownOrder: %v", err)
				}
				if len(*tried) != 0 {
					t.Fatalf("不许试任何候选: %v", *tried)
				}
			},
		},
		{
			name: "weighted_rr_reserved_errors_not_implemented",
			run: func(t *testing.T) {
				// OrderWeightedRR 保留未实现：返 ErrNotImplemented 而非
				// 静默按别的序跑（order.go 保留纪律）。
				m, tried := runMap([]outcome{{"only", 1, nil}})
				_, err := Select(cands(outcome{"only", 1, nil}),
					Selector{Order: OrderWeightedRR}, runner(m))
				if !errors.Is(err, ErrNotImplemented) {
					t.Fatalf("weighted-rr 应 ErrNotImplemented: %v", err)
				}
				if len(*tried) != 0 {
					t.Fatalf("未实现序不许试任何候选: %v", *tried)
				}
			},
		},
		{
			name: "empty_candidates_errors",
			run: func(t *testing.T) {
				_, err := Select[string](nil, Selector{Order: OrderFallback},
					func(Candidate) (string, error) { return "x", nil })
				if !errors.Is(err, ErrNoCandidate) {
					t.Fatalf("空候选应 ErrNoCandidate: %v", err)
				}
			},
		},
		{
			name: "on_attempt_observes_every_attempt",
			run: func(t *testing.T) {
				// 选择器契约面（TS onAttempt）: 每次尝试后都报（成功 nil、失败带错）。
				type obs struct {
					id  string
					err bool
				}
				var seen []obs
				e1 := tagged(FailureServer, errors.New("b down"))
				m, _ := runMap([]outcome{{"b", 9, e1}, {"a", 1, nil}})
				_, err := Select(cands(outcome{"b", 9, e1}, outcome{"a", 1, nil}), Selector{
					Order:   OrderFallback,
					Degrade: RootDegradeAll,
					OnAttempt: func(c Candidate, err error) {
						seen = append(seen, obs{c.ID, err != nil})
					},
				}, runner(m))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				want := []obs{{"b", true}, {"a", false}}
				if fmt.Sprint(seen) != fmt.Sprint(want) {
					t.Fatalf("OnAttempt 应逐试上报: got=%v want=%v", seen, want)
				}
			},
		},
		{
			name: "run_receives_payload_opaque",
			run: func(t *testing.T) {
				// Candidate.Payload any 不透明透传：引擎不解读 Payload。
				type tag struct{ N string }
				cs := []Candidate{{ID: "only", Weight: 1, Payload: tag{N: "标记"}}}
				v, err := Select(cs, Selector{Order: OrderPriority}, func(c Candidate) (string, error) {
					if tg, ok := c.Payload.(tag); ok && tg.N == "标记" {
						return "ok", nil
					}
					return "", fmt.Errorf("payload 丢/变形: %#v", c.Payload)
				})
				if err != nil || v != "ok" {
					t.Fatalf("Payload 应不透明透传: v=%q err=%v", v, err)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}
