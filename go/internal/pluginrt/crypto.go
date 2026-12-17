package pluginrt

// host.crypto primitives used by plugins that build their own upstream
// request signatures and OAuth PKCE pairs (qoder/minimax/intern-ai COSY
// requests, qoder/minimax/sensenova PKCE): RSA-PKCS1v15 encryption returned
// as base64, AES-128-CBC encryption returned as base64, SHA-256 of a text
// returned as unpadded base64url, and n random bytes returned as unpadded
// base64url. These mirror the plugin-facing contract documented in the
// plugins themselves (host.crypto.encryptSecret(pem, plaintext),
// host.crypto.aes128CbcEncrypt(key, iv, plaintext), host.crypto.sha256(text),
// host.crypto.hmacSha256(key, text), host.crypto.randomBytes(n)); all are pure host-side cryptographic
// operations and carry no network access.
//
// Why base64url strings for sha256/randomBytes: the plugin consumers accept
// different shapes (qoder/minimax parse hex/base64url/bytes; workbuddy
// decodes base64url; sensenova calls .toString("base64url") on the returned
// value, which a JS string returns unchanged) — unpadded base64url satisfies
// all of them and is exactly the PKCE S256 encoding.

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
)

// cryptoEncryptSecret encrypts plain with the PEM public key using RSA
// PKCS#1 v1.5 and returns standard base64 ciphertext.
func cryptoEncryptSecret(pemText, plain string) (string, error) {
	block, _ := pem.Decode([]byte(pemText))
	if block == nil {
		return "", errors.New("host.crypto.encryptSecret: bad PEM public key")
	}
	var pub *rsa.PublicKey
	if key, err := x509.ParsePKIXPublicKey(block.Bytes); err == nil {
		rk, ok := key.(*rsa.PublicKey)
		if !ok {
			return "", errors.New("host.crypto.encryptSecret: PEM key is not RSA")
		}
		pub = rk
	} else if rk, err2 := x509.ParsePKCS1PublicKey(block.Bytes); err2 == nil {
		pub = rk
	} else {
		return "", fmt.Errorf("host.crypto.encryptSecret: parse public key: %w", err)
	}
	out, err := rsa.EncryptPKCS1v15(rand.Reader, pub, []byte(plain))
	if err != nil {
		return "", fmt.Errorf("host.crypto.encryptSecret: %w", err)
	}
	return base64.StdEncoding.EncodeToString(out), nil
}

// cryptoAES128CBCEncrypt encrypts plain with AES-128-CBC/PKCS#7 padding and
// returns standard base64 ciphertext.
func cryptoAES128CBCEncrypt(key, iv, plain string) (string, error) {
	if len(key) != 16 {
		return "", fmt.Errorf("host.crypto.aes128CbcEncrypt: key must be 16 bytes, got %d", len(key))
	}
	if len(iv) != aes.BlockSize {
		return "", fmt.Errorf("host.crypto.aes128CbcEncrypt: iv must be 16 bytes, got %d", len(iv))
	}
	block, err := aes.NewCipher([]byte(key))
	if err != nil {
		return "", fmt.Errorf("host.crypto.aes128CbcEncrypt: %w", err)
	}
	raw := []byte(plain)
	pad := aes.BlockSize - len(raw)%aes.BlockSize
	padded := append(raw, bytes.Repeat([]byte{byte(pad)}, pad)...)
	out := make([]byte, len(padded))
	cipher.NewCBCEncrypter(block, []byte(iv)).CryptBlocks(out, padded)
	return base64.StdEncoding.EncodeToString(out), nil
}

// cryptoSHA256 returns the SHA-256 digest of text encoded as unpadded
// base64url (the RFC 7636 S256 challenge encoding).
func cryptoSHA256(text string) string {
	sum := sha256.Sum256([]byte(text))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// cryptoRandomBytes returns n cryptographically random bytes encoded as
// unpadded base64url (charset is RFC 7636 unreserved, so the string is a
// valid PKCE verifier / device salt directly).
func cryptoRandomBytes(n int) (string, error) {
	if n <= 0 || n > 4096 {
		return "", fmt.Errorf("host.crypto.randomBytes: length out of range: %d", n)
	}
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("host.crypto.randomBytes: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// cryptoHMACSHA256 returns HMAC-SHA256(key, text) encoded as unpadded
// base64url (same digest-string shape as cryptoSHA256; plugins decode either
// hex/base64url/bytes).
func cryptoHMACSHA256(keyBytes, msgBytes []byte) string {
	mac := hmac.New(sha256.New, keyBytes)
	_, _ = mac.Write(msgBytes)
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
