package dice

import (
	"encoding/base64"
	"io"
	"strings"

	"sealdice-core/message"
)

// LLBotWireElement matches docs/ipc-protocol.md WireElement union.
type LLBotWireElement struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	ID       string `json:"id,omitempty"`
	Name     string `json:"name,omitempty"`
	All      bool   `json:"all,omitempty"`
	SenderID string `json:"senderId,omitempty"`
	URL      string `json:"url,omitempty"`
	File     string `json:"file,omitempty"`
	Base64   string `json:"base64,omitempty"`
	Mime     string `json:"mime,omitempty"`
	Filename string `json:"filename,omitempty"`
	Target   string `json:"target,omitempty"`
}

func llbotPlatformToSeal(platform string) string {
	switch strings.ToLower(strings.TrimSpace(platform)) {
	case "ntqq", "qq", "onebot", "milky":
		return "QQ"
	case "telegram", "tg":
		return "TG"
	case "discord":
		return "DISCORD"
	case "kook":
		return "KOOK"
	case "dingtalk":
		return "DINGTALK"
	case "slack":
		return "SLACK"
	case "dodo":
		return "DODO"
	default:
		if platform == "" {
			return "QQ"
		}
		return strings.ToUpper(platform)
	}
}

func llbotFormatUserID(sealPlatform, rawUserID string) string {
	if rawUserID == "" {
		return ""
	}
	prefix := sealPlatform + ":"
	if strings.HasPrefix(rawUserID, prefix) {
		return rawUserID
	}
	return prefix + rawUserID
}

func llbotFormatGroupID(sealPlatform, rawGroupID string) string {
	if rawGroupID == "" {
		return ""
	}
	prefix := sealPlatform + "-Group:"
	if strings.HasPrefix(rawGroupID, prefix) {
		return rawGroupID
	}
	return prefix + rawGroupID
}

func llbotExtractRawID(id string) string {
	if idx := strings.Index(id, ":"); idx >= 0 {
		return id[idx+1:]
	}
	return id
}

func llbotWireToSealElements(items []LLBotWireElement) []message.IMessageElement {
	if len(items) == 0 {
		return nil
	}
	out := make([]message.IMessageElement, 0, len(items))
	for _, el := range items {
		switch el.Type {
		case "text":
			if el.Text != "" {
				out = append(out, &message.TextElement{Content: el.Text})
			}
		case "at":
			target := el.ID
			if el.All {
				target = "all"
			}
			out = append(out, &message.AtElement{Target: target})
		case "quote":
			out = append(out, &message.ReplyElement{
				ReplySeq: el.ID,
				Sender:   el.SenderID,
			})
		case "image":
			out = append(out, &message.ImageElement{
				URL: el.URL,
				File: &message.FileElement{
					URL:  el.URL,
					File: el.File,
				},
			})
		case "audio":
			out = append(out, &message.RecordElement{
				File: &message.FileElement{
					URL:  el.URL,
					File: el.File,
				},
			})
		case "file":
			out = append(out, &message.FileElement{
				URL:  el.URL,
				File: el.File,
			})
		case "face":
			out = append(out, &message.FaceElement{FaceID: el.ID})
		case "poke":
			out = append(out, &message.PokeElement{Target: el.Target})
		case "tts":
			out = append(out, &message.TTSElement{Content: el.Text})
		}
	}
	return out
}

func sealElementsToLLBotWire(elements []message.IMessageElement) []LLBotWireElement {
	if len(elements) == 0 {
		return nil
	}
	out := make([]LLBotWireElement, 0, len(elements))
	for _, raw := range elements {
		switch el := raw.(type) {
		case *message.TextElement:
			if el.Content != "" {
				out = append(out, LLBotWireElement{Type: "text", Text: el.Content})
			}
		case *message.AtElement:
			isAll := strings.EqualFold(el.Target, "all")
			out = append(out, LLBotWireElement{
				Type: "at",
				ID:   el.Target,
				All:  isAll,
			})
		case *message.ReplyElement:
			if el.ReplySeq != "" {
				out = append(out, LLBotWireElement{
					Type:     "quote",
					ID:       el.ReplySeq,
					SenderID: el.Sender,
				})
			}
		case *message.ImageElement:
			wire := LLBotWireElement{Type: "image", URL: el.URL}
			if el.File != nil {
				if wire.URL == "" {
					wire.URL = el.File.URL
				}
				wire.File = el.File.File
				wire.Mime = el.File.ContentType
				if wire.URL == "" && el.File.Stream != nil {
					if data, err := io.ReadAll(el.File.Stream); err == nil && len(data) > 0 {
						wire.Base64 = base64.StdEncoding.EncodeToString(data)
					}
				}
			}
			out = append(out, wire)
		case *message.RecordElement:
			wire := LLBotWireElement{Type: "audio"}
			if el.File != nil {
				wire.URL = el.File.URL
				wire.File = el.File.File
			}
			out = append(out, wire)
		case *message.FileElement:
			wire := LLBotWireElement{
				Type: "file",
				URL:  el.URL,
				File: el.File,
				Mime: el.ContentType,
			}
			out = append(out, wire)
		case *message.FaceElement:
			if el.FaceID != "" {
				out = append(out, LLBotWireElement{Type: "face", ID: el.FaceID})
			}
		case *message.PokeElement:
			if el.Target != "" {
				out = append(out, LLBotWireElement{Type: "poke", Target: el.Target})
			}
		case *message.TTSElement:
			if el.Content != "" {
				out = append(out, LLBotWireElement{Type: "tts", Text: el.Content})
			}
		}
	}
	return out
}
