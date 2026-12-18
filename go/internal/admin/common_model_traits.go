package admin

// common_model_traits.go — 共性表（模型 id → 能力参数），TS
// lib/catalog/common-model-traits.ts 的 Go 平移。
//
// 目录合成时它是最后一层，只补前面各层都没说的字段：
//
//	人工元数据（override） > 行里的 traits（上游报告） > 代码表 > 共性表（开关打开且命中） > 最小形状
//
// 缺键是「不知道」，不是 false/0/空数组；所以每一层都按字段是否存在来补，
// 不能被前一层显式写的 false/0/[] 覆盖。表本身只读，嵌入二进制，运行期不碰
// 文件系统（插件/容器镜像是纯 Go 二进制）。

import (
	_ "embed"
	"encoding/json"
	"regexp"
	"strings"
	"sync"
)

//go:embed common_model_traits.json
var commonModelTraitsJSON []byte

const commonApproxMinLength = 5

type commonTraitSet struct {
	contextWindow    int64
	hasContextWindow bool
	maxOutputTokens  int64
	hasMaxOutput     bool
	reasoning        bool
	hasReasoning     bool
	toolCall         bool
	hasToolCall      bool
	efforts          []string
	hasEfforts       bool
	credits          float64
	hasCredits       bool
}

var (
	commonTraitsOnce  sync.Once
	commonTraitsTable map[string]commonTraitSet
	commonTailRe      = regexp.MustCompile(`-?(\d{8}|\d{4})$`)
	commonMultiDashRe = regexp.MustCompile(`-{2,}`)
)

func loadCommonTraitsTable() map[string]commonTraitSet {
	table := map[string]commonTraitSet{}
	var raw struct {
		Models map[string]map[string]any `json:"models"`
	}
	if err := json.Unmarshal(commonModelTraitsJSON, &raw); err != nil {
		return table
	}
	for id, fields := range raw.Models {
		key := normalizeCommonModelID(id)
		if key == "" {
			continue
		}
		var t commonTraitSet
		if v, ok := traitNumberVal(fields["contextWindow"]); ok {
			t.contextWindow = int64(v)
			t.hasContextWindow = true
		}
		if v, ok := traitNumberVal(fields["maxOutputTokens"]); ok {
			t.maxOutputTokens = int64(v)
			t.hasMaxOutput = true
		}
		if v, ok := fields["reasoning"].(bool); ok {
			t.reasoning = v
			t.hasReasoning = true
		}
		if v, ok := fields["toolCall"].(bool); ok {
			t.toolCall = v
			t.hasToolCall = true
		}
		if arr, ok := fields["efforts"].([]any); ok {
			efforts := make([]string, 0, len(arr))
			for _, e := range arr {
				if s, ok := e.(string); ok {
					efforts = append(efforts, s)
				}
			}
			t.efforts = efforts
			t.hasEfforts = true
		}
		if v, ok := traitNumberVal(fields["credits"]); ok {
			t.credits = v
			t.hasCredits = true
		}
		table[key] = t
	}
	return table
}

func commonTraitsTableOf() map[string]commonTraitSet {
	commonTraitsOnce.Do(func() {
		commonTraitsTable = loadCommonTraitsTable()
	})
	return commonTraitsTable
}

func normalizeCommonModelID(id string) string {
	s := strings.ToLower(strings.TrimSpace(id))
	if slash := strings.LastIndex(s, "/"); slash >= 0 {
		s = s[slash+1:]
	}
	// 末尾 4/8 位日期或版本尾巴（含粘在名字后的写法）去掉，整串数字不动。
	if loc := commonTailRe.FindStringIndex(s); loc != nil && loc[0] > 0 {
		before := s[:loc[0]]
		if len(before) > 0 && !isDigitByte(before[len(before)-1]) {
			s = before
		}
	}
	s = strings.ReplaceAll(strings.ReplaceAll(s, ".", "-"), "_", "-")
	s = commonMultiDashRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	return s
}

func isDigitByte(b byte) bool { return b >= '0' && b <= '9' }

func compressedCommonID(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func commonApproximates(wanted, key string) bool {
	keyForm := compressedCommonID(normalizeCommonModelID(key))
	if len(keyForm) < commonApproxMinLength {
		return false
	}
	wantedForm := compressedCommonID(wanted)
	return wantedForm != keyForm &&
		(strings.HasPrefix(wantedForm, keyForm) || strings.HasSuffix(wantedForm, keyForm))
}

func lookupCommonModelID(id string) (commonTraitSet, bool) {
	wanted := normalizeCommonModelID(id)
	if wanted == "" {
		return commonTraitSet{}, false
	}
	table := commonTraitsTableOf()
	if t, ok := table[wanted]; ok {
		return t, true
	}
	var hitKey string
	hits := 0
	for key := range table {
		if commonApproximates(wanted, key) {
			hitKey = key
			hits++
		}
	}
	if hits == 1 {
		return table[hitKey], true
	}
	return commonTraitSet{}, false
}

// commonTraitsOf mirrors TS commonTraitsOf: known-but-empty shell is a hit
// with all presence flags false; unknown id is not found.
func commonTraitsOf(id string) (commonTraitSet, bool) {
	return lookupCommonModelID(id)
}

// applyCommonTraitsToModel fills only fields the earlier layers left nil.
func applyCommonTraitsToModel(m *catalogModel, id string) {
	t, ok := commonTraitsOf(id)
	if !ok || m == nil {
		return
	}
	if m.ContextWindow == nil && t.hasContextWindow {
		v := t.contextWindow
		m.ContextWindow = &v
	}
	if m.MaxOutputTokens == nil && t.hasMaxOutput {
		v := t.maxOutputTokens
		m.MaxOutputTokens = &v
	}
	if m.Reasoning == nil && t.hasReasoning {
		v := t.reasoning
		m.Reasoning = &v
	}
	if m.ToolCall == nil && t.hasToolCall {
		v := t.toolCall
		m.ToolCall = &v
	}
	if m.EffortOptions == nil && t.hasEfforts {
		m.EffortOptions = append([]string(nil), t.efforts...)
	}
	if m.Credits == nil && t.hasCredits {
		v := t.credits
		m.Credits = &v
	}
}

// applyCommonTraitsToTraits fills only missing keys on a loose traits map.
func applyCommonTraitsToTraits(traits modelTraits, id string) {
	t, ok := commonTraitsOf(id)
	if !ok {
		return
	}
	if _, exists := traits["contextWindow"]; !exists && t.hasContextWindow {
		traits["contextWindow"] = float64(t.contextWindow)
	}
	if _, exists := traits["maxOutputTokens"]; !exists && t.hasMaxOutput {
		traits["maxOutputTokens"] = float64(t.maxOutputTokens)
	}
	if _, exists := traits["reasoning"]; !exists && t.hasReasoning {
		traits["reasoning"] = t.reasoning
	}
	if _, exists := traits["toolCall"]; !exists && t.hasToolCall {
		traits["toolCall"] = t.toolCall
	}
	if _, exists := traits["efforts"]; !exists && t.hasEfforts {
		traits["efforts"] = append([]string(nil), t.efforts...)
	}
	if _, exists := traits["credits"]; !exists && t.hasCredits {
		traits["credits"] = float64(t.credits)
	}
}
