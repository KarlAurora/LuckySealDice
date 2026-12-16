package dice

import (
	"encoding/base64"
	"io"
	"strings"

	"sealdice-core/message"
)

const (
	sealPlatformQQ       = "QQ"
	sealPlatformTG       = "TG"
	sealPlatformDiscord  = "DISCORD"
	sealPlatformKook     = "KOOK"
	sealPlatformDingTalk = "DINGTALK"
	sealPlatformSlack    = "SLACK"
	sealPlatformDodo     = "DODO"

	wireTypeText  = "text"
	wireTypeAt    = "at"
	wireTypeQuote = "quote"
	wireTypeImage = "image"
	wireTypeAudio = "audio"
	wireTypeFile  = "file"
	wireTypeFace  = "face"
	wireTypePoke  = "poke"
	wireTypeTTS   = "tts"

	wireAtAllTarget = "all"

	// Cap inline image base64 reads so an unexpectedly large stream cannot exhaust sidecar memory.
	maxInlineImageBytes = 16 * 1024 * 1024
)

// LLBotWireElement represents a platform-neutral message segment exchanged over the
// LuckyLilliaBot JSON-RPC 2.0 IPC bridge.
type LLBotWireElement struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	ID       string `json:"id,omitempty"`
	Name     string `json:"name,omitempty"`
	IsAll    bool   `json:"isAll,omitempty"`
	SenderID string `json:"senderId,omitempty"`
	URL      string `json:"url,omitempty"`
	File     string `json:"file,omitempty"`
	Base64   string `json:"base64,omitempty"`
	Mime     string `json:"mime,omitempty"`
	Target   string `json:"target,omitempty"`
}

func llbotPlatformToSeal(platform string) string {
	normalized := strings.ToLower(strings.TrimSpace(platform))
	switch normalized {
	case "", "ntqq", "qq", "onebot", "milky":
		return sealPlatformQQ
	case "telegram", "tg":
		return sealPlatformTG
	case "discord":
		return sealPlatformDiscord
	case "kook":
		return sealPlatformKook
	case "dingtalk":
		return sealPlatformDingTalk
	case "slack":
		return sealPlatformSlack
	case "dodo":
		return sealPlatformDodo
	default:
		return strings.ToUpper(normalized)
	}
}

func llbotFormatPrefixedID(prefix, rawID string) string {
	if rawID == "" {
		return ""
	}
	if strings.HasPrefix(rawID, prefix) {
		return rawID
	}
	return prefix + rawID
}

func llbotFormatUserID(sealPlatform, rawUserID string) string {
	return llbotFormatPrefixedID(sealPlatform+":", rawUserID)
}

func llbotFormatGroupID(sealPlatform, rawGroupID string) string {
	return llbotFormatPrefixedID(sealPlatform+"-Group:", rawGroupID)
}

func llbotExtractRawID(id string) string {
	if idx := strings.Index(id, ":"); idx >= 0 {
		return id[idx+1:]
	}
	return id
}

func imageElementToWire(element *message.ImageElement) LLBotWireElement {
	wireElement := LLBotWireElement{Type: wireTypeImage, URL: element.URL}
	if element.File == nil {
		return wireElement
	}
	if wireElement.URL == "" {
		wireElement.URL = element.File.URL
	}
	wireElement.File = element.File.File
	wireElement.Mime = element.File.ContentType
	if wireElement.URL != "" || element.File.Stream == nil {
		return wireElement
	}
	limitedReader := io.LimitReader(element.File.Stream, maxInlineImageBytes)
	if imageBytes, err := io.ReadAll(limitedReader); err == nil && len(imageBytes) > 0 {
		wireElement.Base64 = base64.StdEncoding.EncodeToString(imageBytes)
	}
	return wireElement
}

func llbotWireToSealElements(wireElements []LLBotWireElement) []message.IMessageElement {
	if len(wireElements) == 0 {
		return nil
	}
	sealElements := make([]message.IMessageElement, 0, len(wireElements))
	for _, wireElement := range wireElements {
		switch wireElement.Type {
		case wireTypeText:
			if wireElement.Text != "" {
				sealElements = append(sealElements, &message.TextElement{Content: wireElement.Text})
			}
		case wireTypeAt:
			target := wireElement.ID
			if wireElement.IsAll {
				target = wireAtAllTarget
			}
			sealElements = append(sealElements, &message.AtElement{Target: target})
		case wireTypeQuote:
			sealElements = append(sealElements, &message.ReplyElement{
				ReplySeq: wireElement.ID,
				Sender:   wireElement.SenderID,
			})
		case wireTypeImage:
			sealElements = append(sealElements, &message.ImageElement{
				URL: wireElement.URL,
				File: &message.FileElement{
					URL:  wireElement.URL,
					File: wireElement.File,
				},
			})
		case wireTypeAudio:
			sealElements = append(sealElements, &message.RecordElement{
				File: &message.FileElement{
					URL:  wireElement.URL,
					File: wireElement.File,
				},
			})
		case wireTypeFile:
			sealElements = append(sealElements, &message.FileElement{
				URL:  wireElement.URL,
				File: wireElement.File,
			})
		case wireTypeFace:
			sealElements = append(sealElements, &message.FaceElement{FaceID: wireElement.ID})
		case wireTypePoke:
			sealElements = append(sealElements, &message.PokeElement{Target: wireElement.Target})
		case wireTypeTTS:
			sealElements = append(sealElements, &message.TTSElement{Content: wireElement.Text})
		}
	}
	return sealElements
}

func sealElementsToLLBotWire(sealElements []message.IMessageElement) []LLBotWireElement {
	if len(sealElements) == 0 {
		return nil
	}
	wireElements := make([]LLBotWireElement, 0, len(sealElements))
	for _, rawElement := range sealElements {
		switch element := rawElement.(type) {
		case *message.TextElement:
			if element.Content != "" {
				wireElements = append(wireElements, LLBotWireElement{Type: wireTypeText, Text: element.Content})
			}
		case *message.AtElement:
			isAll := strings.EqualFold(element.Target, wireAtAllTarget)
			wireElements = append(wireElements, LLBotWireElement{
				Type:  wireTypeAt,
				ID:    element.Target,
				IsAll: isAll,
			})
		case *message.ReplyElement:
			if element.ReplySeq != "" {
				wireElements = append(wireElements, LLBotWireElement{
					Type:     wireTypeQuote,
					ID:       element.ReplySeq,
					SenderID: element.Sender,
				})
			}
		case *message.ImageElement:
			wireElements = append(wireElements, imageElementToWire(element))
		case *message.RecordElement:
			wireElement := LLBotWireElement{Type: wireTypeAudio}
			if element.File != nil {
				wireElement.URL = element.File.URL
				wireElement.File = element.File.File
			}
			wireElements = append(wireElements, wireElement)
		case *message.FileElement:
			wireElements = append(wireElements, LLBotWireElement{
				Type: wireTypeFile,
				URL:  element.URL,
				File: element.File,
				Mime: element.ContentType,
			})
		case *message.FaceElement:
			if element.FaceID != "" {
				wireElements = append(wireElements, LLBotWireElement{Type: wireTypeFace, ID: element.FaceID})
			}
		case *message.PokeElement:
			if element.Target != "" {
				wireElements = append(wireElements, LLBotWireElement{Type: wireTypePoke, Target: element.Target})
			}
		case *message.TTSElement:
			if element.Content != "" {
				wireElements = append(wireElements, LLBotWireElement{Type: wireTypeTTS, Text: element.Content})
			}
		}
	}
	return wireElements
}
