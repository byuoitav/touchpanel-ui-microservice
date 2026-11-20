package socket

import (
	"sort"

	"github.com/byuoitav/common/v2/events"
)

// Audio UI settings cannot always be inferred from hardware state: a muted
// display may be auto-muted, and device volume combines master and mix levels.
func IsAudioUIEvent(event events.Event) bool {
	switch event.Key {
	case "master-volume", "master-mute", "mix-level", "mix-mute":
		return true
	}
	return false
}

type cachedAudioEvent struct {
	event events.Event
	order uint64
}

// Accessed only by the hub's run goroutine, including on client registration.
type audioState struct {
	latest map[string]cachedAudioEvent
	order  uint64
}

func (s *audioState) remember(event events.Event) {
	if event.Key == "power" && event.Value == "standby" {
		s.latest = nil
		return
	}
	if !IsAudioUIEvent(event) {
		return
	}
	if s.latest == nil {
		s.latest = make(map[string]cachedAudioEvent)
	}
	key := event.Key + ":" + event.TargetDevice.DeviceID
	if previous, ok := s.latest[key]; ok && !event.Timestamp.IsZero() && !event.Timestamp.After(previous.event.Timestamp) {
		return
	}
	s.order++
	s.latest[key] = cachedAudioEvent{event: event, order: s.order}
}

func (s *audioState) snapshot() interface{} {
	ordered := make([]cachedAudioEvent, 0, len(s.latest))
	for _, event := range s.latest {
		ordered = append(ordered, event)
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].order < ordered[j].order })
	data := make([]events.Event, 0, len(ordered))
	for _, event := range ordered {
		data = append(data, event.event)
	}
	return struct {
		Key  string         `json:"key"`
		Data []events.Event `json:"data"`
	}{Key: "audio-state", Data: data}
}
