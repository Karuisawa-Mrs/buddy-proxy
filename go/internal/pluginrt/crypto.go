package pluginrt

// host.crypto primitives used by plugins that build their own upstream
// request signatures (qoder/minimax/intern-ai COSY requests): RSA-PKCS1v15
// encryption returned as base64 and AES-128-CBC encryption returned as base64.
// These mirror the plugin-facing contract documented in the plugins themselves
// (host.crypto.encryptSecret(pem, plaintext), host.crypto.aes128CbcEncrypt(key,
// iv, plaintext)); both are pure host-side cryptographic operations and carry
// no network access.

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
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
