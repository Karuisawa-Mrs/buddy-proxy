package admin

import (
	"testing"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

// Responses 续接缓存是 Beta 开关：默认关闭、在 gateway 组、布尔类型。
func TestListConfigResponsesHistoryCacheBetaDefaultOff(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	items := listConfigItems(t, svc)
	it, ok := configByKey(items)["RESPONSES_HISTORY_CACHE_ENABLED"]
	if !ok {
		t.Fatal("ListConfig 缺少 RESPONSES_HISTORY_CACHE_ENABLED")
	}
	if it.GetLabel() != "Responses 续接缓存" {
		t.Fatalf("label = %q", it.GetLabel())
	}
	if it.GetGroup() != "gateway" {
		t.Fatalf("group = %q, want gateway", it.GetGroup())
	}
	if it.GetKind() != adminv1.ConfigKind_CONFIG_KIND_BOOLEAN {
		t.Fatalf("kind = %v, want boolean", it.GetKind())
	}
	if it.GetValue() != "false" || it.GetFallback() != "false" || it.GetSource() != "default" {
		t.Fatalf("default state = value %q fallback %q source %q, want false/false/default",
			it.GetValue(), it.GetFallback(), it.GetSource())
	}
	if !it.GetBeta() {
		t.Fatal("beta = false, want true")
	}
}
