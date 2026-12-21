package config

import (
	"testing"
)

func TestLoad_RedisURL_ManagedWithAuthAndTLS(t *testing.T) {
	t.Setenv("CAVIX_WEBHOOK_SECRET", "s")
	t.Setenv("CAVIX_REDIS_URL", "rediss://default:p%40ss@my-redis.example.com:6380")

	c, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if c.RedisAddr != "my-redis.example.com:6380" {
		t.Errorf("RedisAddr = %q", c.RedisAddr)
	}
	if c.RedisUsername != "default" {
		t.Errorf("RedisUsername = %q", c.RedisUsername)
	}
	if c.RedisPassword != "p@ss" { // URL-decoded
		t.Errorf("RedisPassword = %q", c.RedisPassword)
	}
	if !c.RedisTLS {
		t.Error("RedisTLS should be true for rediss://")
	}
}

func TestLoad_HonorsPORT(t *testing.T) {
	t.Setenv("CAVIX_WEBHOOK_SECRET", "s")
	t.Setenv("PORT", "10000")

	c, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if c.Addr != ":10000" {
		t.Errorf("Addr = %q, want :10000 (from $PORT)", c.Addr)
	}
}

func TestLoad_DiscreteRedisVars_NoTLSByDefault(t *testing.T) {
	t.Setenv("CAVIX_WEBHOOK_SECRET", "s")
	t.Setenv("CAVIX_REDIS_ADDR", "127.0.0.1:6379")
	t.Setenv("CAVIX_REDIS_PASSWORD", "pw")

	c, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if c.RedisAddr != "127.0.0.1:6379" || c.RedisPassword != "pw" || c.RedisTLS {
		t.Errorf("got addr=%q pw=%q tls=%v", c.RedisAddr, c.RedisPassword, c.RedisTLS)
	}
}

// An unreadable Redis URL used to leave the address empty, which selects the
// in-memory queue: webhooks acknowledged, reviews never run.
func TestLoadRefusesAnUnreadableRedisURL(t *testing.T) {
	t.Setenv("CAVIX_WEBHOOK_SECRET", "s")
	for _, bad := range []string{"redis://user:p%zz@host:6379", "host:6379", "https://host"} {
		t.Setenv("CAVIX_REDIS_URL", bad)
		if _, err := Load(); err == nil {
			t.Fatalf("%q must be refused", bad)
		}
	}
	t.Setenv("CAVIX_REDIS_URL", "rediss://default:pw@redis.example.com:6380")
	c, err := Load()
	if err != nil || c.RedisAddr != "redis.example.com:6380" || c.RedisPassword != "pw" || !c.RedisTLS {
		t.Fatalf("valid URL not honoured: %+v %v", c, err)
	}
}

// Both services have to be configurable with either spelling, or one writes to a
// queue the other is not reading.
func TestLoad_RedisHostAndPort(t *testing.T) {
	t.Setenv("CAVIX_WEBHOOK_SECRET", "s")
	t.Setenv("CAVIX_REDIS_HOST", "cavix-redis")
	c, err := Load()
	if err != nil || c.RedisAddr != "cavix-redis:6379" {
		t.Fatalf("addr = %q, err = %v", c.RedisAddr, err)
	}
}
