package pipeline

import "testing"

func TestQuotaExhaustedProbeAnyTokenPlanWindowEmpty(t *testing.T) {
	now := int64(1_800_000_000_000)
	future := now + 3_600_000
	cases := []struct {
		name  string
		probe *quotaProbe
		want  bool
	}{
		{
			name: "任一窗口见底即用尽",
			probe: &quotaProbe{
				State: "ok",
				TokenPlan: &struct {
					Windows []struct {
						RemainingPercent int32 `json:"remainingPercent"`
						ResetsAt         int64 `json:"resetsAt"`
					} `json:"windows"`
				}{
					Windows: []struct {
						RemainingPercent int32 `json:"remainingPercent"`
						ResetsAt         int64 `json:"resetsAt"`
					}{
						{RemainingPercent: 0, ResetsAt: future},
						{RemainingPercent: 80, ResetsAt: future},
						{RemainingPercent: 90, ResetsAt: future},
					},
				},
			},
			want: true,
		},
		{
			name: "全部窗口还有额度不用尽",
			probe: &quotaProbe{
				State: "ok",
				TokenPlan: &struct {
					Windows []struct {
						RemainingPercent int32 `json:"remainingPercent"`
						ResetsAt         int64 `json:"resetsAt"`
					} `json:"windows"`
				}{
					Windows: []struct {
						RemainingPercent int32 `json:"remainingPercent"`
						ResetsAt         int64 `json:"resetsAt"`
					}{
						{RemainingPercent: 10, ResetsAt: future},
						{RemainingPercent: 80, ResetsAt: future},
					},
				},
			},
			want: false,
		},
	}
	for _, c := range cases {
		if got := quotaExhaustedProbe(c.probe); got != c.want {
			t.Errorf("%s: quotaExhaustedProbe=%v want %v", c.name, got, c.want)
		}
	}
}
