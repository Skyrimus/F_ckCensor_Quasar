package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const listURL = "https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json"
const maxList = 3_000_000
const maxRows = 50_000

var idPattern = regexp.MustCompile(`^[0-9]{1,20}$`)
var assetPattern = regexp.MustCompile(`^https://raw\.githubusercontent\.com/fcensor-data/FkCensorData(_[0-9]+)?/(refs/heads/main|main|[0-9a-f]{40})/tracks/[0-9A-Za-z._~%+=-]+(\?[0-9A-Za-z._~%&+=-]*)?$`)
var versionPattern = regexp.MustCompile(`^(>=|<=|!=|[><=^~])?\s*([0-9]+(\.[0-9]+)*)$`)

type row struct {
	ID, URL  string
	Duration int64
	Format   string
}

type track struct {
	ID         json.RawMessage
	URL        json.RawMessage
	V          json.RawMessage
	DurationMS json.RawMessage
}

type storage struct {
	URLTemplate string
	Tracks      map[string]json.RawMessage
	TrackIDs    []json.RawMessage
}

type remoteList struct {
	Sources []struct {
		SupportedVersions json.RawMessage
		TracksStorages    []storage
	}
}

func scalar(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	if raw[0] == '"' {
		var value string
		if json.Unmarshal(raw, &value) == nil {
			return value
		}
	}
	if raw[0] >= '0' && raw[0] <= '9' {
		return string(raw)
	}
	return ""
}

func compareVersion(a, b []uint64) int {
	for i := 0; i < len(a) || i < len(b); i++ {
		var left, right uint64
		if i < len(a) {
			left = a[i]
		}
		if i < len(b) {
			right = b[i]
		}
		if left < right {
			return -1
		}
		if left > right {
			return 1
		}
	}
	return 0
}

func compatible(raw json.RawMessage) bool {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) || bytes.Equal(raw, []byte("false")) {
		return true
	}
	var constraints []string
	if json.Unmarshal(raw, &constraints) != nil {
		var value string
		if json.Unmarshal(raw, &value) != nil {
			return false
		}
		if value == "" {
			return true
		}
		constraints = strings.Split(value, "&")
	}
	current := []uint64{2, 0, 0}
	for _, constraint := range constraints {
		match := versionPattern.FindStringSubmatch(strings.TrimSpace(constraint))
		if match == nil {
			return false
		}
		var expected []uint64
		for _, piece := range strings.Split(match[2], ".") {
			part, err := strconv.ParseUint(piece, 10, 32)
			if err != nil {
				return false
			}
			expected = append(expected, part)
		}
		cmp := compareVersion(current, expected)
		var ok bool
		switch match[1] {
		case "", ">=":
			ok = cmp >= 0
		case ">":
			ok = cmp > 0
		case "<=":
			ok = cmp <= 0
		case "<":
			ok = cmp < 0
		case "=":
			ok = cmp == 0
		case "!=":
			ok = cmp != 0
		case "^", "~":
			major, minor, patch := expected[0], uint64(0), uint64(0)
			if len(expected) > 1 {
				minor = expected[1]
			}
			if len(expected) > 2 {
				patch = expected[2]
			}
			upper := []uint64{major + 1, 0, 0}
			if match[1] == "~" && len(expected) > 1 {
				upper = []uint64{major, minor + 1, 0}
			}
			if match[1] == "^" && major == 0 && len(expected) > 1 {
				upper = []uint64{0, minor + 1, 0}
				if minor == 0 && len(expected) > 2 {
					upper = []uint64{0, 0, patch + 1}
				}
			}
			ok = cmp >= 0 && compareVersion(current, upper) < 0
		}
		if !ok {
			return false
		}
	}
	return true
}

func allowedURL(value string) bool {
	if len(value) > 2048 || !assetPattern.MatchString(value) {
		return false
	}
	parsed, err := url.Parse(value)
	if err != nil {
		return false
	}
	name := strings.Split(parsed.Path, "/tracks/")
	return len(name) == 2 && name[1] != "." && name[1] != ".." && !strings.Contains(name[1], "/")
}

func parseList(body []byte) ([]row, error) {
	var list remoteList
	if err := json.Unmarshal(body, &list); err != nil {
		return nil, err
	}
	var stores []storage
	for i := len(list.Sources) - 1; i >= 0; i-- {
		entry := list.Sources[i]
		if compatible(entry.SupportedVersions) {
			stores = append(stores, entry.TracksStorages...)
		}
	}
	chosen := make(map[string]row)
	add := func(id, location string, meta track) {
		if _, exists := chosen[id]; exists || !idPattern.MatchString(id) || location == "" {
			return
		}
		if ver := scalar(meta.V); ver != "" {
			sep := "?"
			if strings.Contains(location, "?") {
				sep = "&"
			}
			location += sep + "v=" + strings.ReplaceAll(url.QueryEscape(ver), "+", "%20")
		}
		if !strings.Contains(location, "://") {
			location = "https://" + location
		}
		seconds, _ := strconv.ParseFloat(string(meta.DurationMS), 64)
		var duration int64
		if seconds > 0 && seconds <= 2147483647 && seconds == float64(int64(seconds)) {
			duration = int64(seconds)
		}
		chosen[id] = row{ID: id, URL: location, Duration: duration}
	}
	for _, store := range stores {
		for id, raw := range store.Tracks {
			var meta track
			location := scalar(raw)
			if len(raw) > 0 && raw[0] == '{' {
				if err := json.Unmarshal(raw, &meta); err != nil {
					return nil, err
				}
				location = scalar(meta.URL)
			}
			if location != "" && !strings.Contains(location, "://") {
				if store.URLTemplate == "" {
					continue
				}
				location = strings.Replace(store.URLTemplate, "%%", location, 1)
			}
			add(id, location, meta)
		}
		if store.URLTemplate == "" {
			continue
		}
		for _, raw := range store.TrackIDs {
			var meta track
			id := scalar(raw)
			if len(raw) > 0 && raw[0] == '{' {
				if err := json.Unmarshal(raw, &meta); err != nil {
					return nil, err
				}
				id = scalar(meta.ID)
			}
			add(id, strings.Replace(store.URLTemplate, "%%", id, 1), meta)
		}
	}
	out := make([]row, 0, len(chosen))
	for _, entry := range chosen {
		if allowedURL(entry.URL) {
			out = append(out, entry)
		}
	}
	if len(out) == 0 || len(out) > maxRows {
		return nil, errors.New("invalid number of replacements")
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func has(data []byte, pos int, marker string) bool {
	return pos <= len(data) && bytes.HasPrefix(data[pos:], []byte(marker))
}

func format(data []byte) string {
	switch {
	case has(data, 0, "fLaC"):
		return "flac"
	case has(data, 0, "OggS"):
		return "ogg"
	case has(data, 4, "ftyp"):
		return "mp4"
	case has(data, 0, "RIFF") && has(data, 8, "WAVE"):
		return "wav"
	case len(data) >= 7 && data[0] == 255 && data[1]&0xf6 == 0xf0:
		return "aac-adts"
	case len(data) >= 4 && data[0] == 255 && data[1]&0xe0 == 0xe0:
		bitrate := data[2] >> 4
		if (data[1]>>3)&3 != 1 && (data[1]>>1)&3 == 1 && bitrate > 0 && bitrate < 15 && (data[2]>>2)&3 != 3 {
			return "mp3"
		}
	}
	return "unknown"
}

func id3Size(data []byte) int {
	if has(data, 0, "TAG") {
		return 128
	}
	if len(data) < 10 || !has(data, 0, "ID3") || data[3] < 2 || data[3] > 4 {
		return 0
	}
	size := 0
	for _, b := range data[6:10] {
		if b > 127 {
			return 0
		}
		size = size*128 + int(b)
	}
	if data[3] == 4 && data[5]&16 != 0 {
		size += 10
	}
	return size + 10
}

var missing = errors.New("audio unavailable")

func prefix(client *http.Client, address string, offset, limit int) ([]byte, error) {
	req, err := http.NewRequest("GET", address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+limit-1))
	req.Header.Set("Accept-Encoding", "identity")
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == 404 || res.StatusCode == 410 {
		return nil, missing
	}
	if res.StatusCode == 206 {
		var start, end int
		if n, _ := fmt.Sscanf(res.Header.Get("Content-Range"), "bytes %d-%d/", &start, &end); n != 2 || start != offset || end < start || end >= offset+limit {
			return nil, errors.New("invalid Content-Range")
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, int64(limit+1)))
		if err == nil && len(data) != end-start+1 {
			err = io.ErrUnexpectedEOF
		}
		return data, err
	}
	if res.StatusCode != 200 || offset != 0 {
		return nil, fmt.Errorf("audio HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, int64(limit)))
}

func probe(client *http.Client, address string) (string, error) {
	offset := 0
	data, err := prefix(client, address, 0, 128*1024)
	for tags := 0; tags < 16; tags++ {
		if errors.Is(err, missing) {
			return "unavailable", nil
		}
		if err != nil {
			return "", err
		}
		skip := id3Size(data)
		if skip == 0 {
			return format(data), nil
		}
		offset += skip
		if skip+12 <= len(data) {
			data = data[skip:]
			continue
		}
		data, err = prefix(client, address, offset, 4096)
	}
	if err != nil {
		return "", err
	}
	return "unknown", nil
}

func classify(client *http.Client, rows []row, previous map[string]row) (bool, error) {
	work := make(chan int)
	results := make(chan error, 4)
	for range 4 {
		go func() {
			var first error
			for i := range work {
				entry := &rows[i]
				old := previous[entry.ID]
				if old.URL == entry.URL && old.Format != "" && old.Format != "unavailable" {
					entry.Format = old.Format
					continue
				}
				if first != nil {
					continue
				}
				entry.Format, first = probe(client, entry.URL)
				if first != nil {
					first = fmt.Errorf("track %s: %w", entry.ID, first)
				}
			}
			results <- first
		}()
	}
	for i := range rows {
		work <- i
	}
	close(work)
	var failure error
	for range 4 {
		if err := <-results; err != nil {
			failure = err
		}
	}
	if failure != nil {
		return false, failure
	}
	allAvailable, mp3 := true, 0
	for _, entry := range rows {
		if entry.Format == "unavailable" {
			allAvailable = false
		}
		if entry.Format == "mp3" {
			mp3++
		}
	}
	if mp3 == 0 {
		return false, errors.New("index contains no MP3 replacements")
	}
	return allAvailable, nil
}

func readIndex(path string) (map[string]row, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	scan := bufio.NewScanner(io.LimitReader(file, 8_000_001))
	scan.Buffer(make([]byte, 4096), 4096)
	if !scan.Scan() || scan.Text() != "FKC2" {
		return nil, errors.New("invalid local index")
	}
	out := map[string]row{}
	for scan.Scan() {
		fields := strings.Split(scan.Text(), "\t")
		if len(fields) != 4 || !idPattern.MatchString(fields[0]) || !allowedURL(fields[1]) || len(out) >= maxRows {
			return nil, errors.New("invalid local index row")
		}
		if _, exists := out[fields[0]]; exists {
			return nil, errors.New("duplicate local track ID")
		}
		duration, err := strconv.ParseInt(fields[2], 10, 32)
		if err != nil || duration < 0 {
			return nil, errors.New("invalid local duration")
		}
		switch fields[3] {
		case "mp3", "mp4", "flac", "ogg", "wav", "aac-adts", "unknown", "unavailable":
		default:
			return nil, errors.New("invalid local format")
		}
		out[fields[0]] = row{fields[0], fields[1], duration, fields[3]}
	}
	return out, scan.Err()
}

func encode(rows []row, withFormat bool) []byte {
	var buffer bytes.Buffer
	if withFormat {
		buffer.WriteString("FKC2\n")
	} else {
		buffer.WriteString("FKC1\n")
	}
	for _, entry := range rows {
		fmt.Fprintf(&buffer, "%s\t%s\t%d", entry.ID, entry.URL, entry.Duration)
		if withFormat {
			fmt.Fprintf(&buffer, "\t%s", entry.Format)
		}
		buffer.WriteByte('\n')
	}
	return buffer.Bytes()
}

func publish(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".fkc-index-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if err == nil {
		err = file.Chmod(0644)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(file.Name(), path); err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

func lock(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

type validator struct{ ETag, Digest string }

func update(client *http.Client, directory string, manual bool) error {
	work, err := lock(filepath.Join(directory, "update.lock"))
	if err != nil {
		return err
	}
	defer work.Close()
	stateFile := filepath.Join(directory, "update-state.json")
	index := filepath.Join(directory, "playback.tsv")
	var stamp validator
	state, _ := os.ReadFile(stateFile)
	if len(state) < 4096 {
		_ = json.Unmarshal(state, &stamp)
	}
	previous, err := readIndex(index)
	if err != nil {
		previous = nil
		stamp = validator{}
		log.Printf("index cache: %v", err)
	}
	current, _ := os.ReadFile(index)
	if stamp.Digest != fmt.Sprintf("%x", sha256.Sum256(current)) {
		stamp = validator{}
	}
	req, err := http.NewRequest("GET", listURL, nil)
	if err != nil {
		return err
	}
	if stamp.ETag != "" {
		req.Header.Set("If-None-Match", stamp.ETag)
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == 304 {
		return nil
	}
	if res.StatusCode != 200 {
		return fmt.Errorf("list HTTP %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxList+1))
	if err != nil {
		return err
	}
	if len(body) > maxList {
		return errors.New("list exceeds size limit")
	}
	entries, err := parseList(body)
	if err != nil {
		return err
	}
	allAvailable, err := classify(client, entries, previous)
	if err != nil {
		return err
	}
	if !manual && !enabled(directory) {
		return nil
	}
	result := encode(entries, true)
	if !bytes.Equal(result, current) {
		if err = publish(index, result); err != nil {
			return err
		}
		log.Printf("published %d replacements", len(entries))
	}
	if !allAvailable {
		if err = os.Remove(stateFile); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		log.Print("unavailable audio will be retried on the next check")
		return nil
	}
	state, err = json.Marshal(validator{res.Header.Get("ETag"), fmt.Sprintf("%x", sha256.Sum256(result))})
	if err != nil {
		return err
	}
	if old, _ := os.ReadFile(stateFile); bytes.Equal(old, state) {
		return nil
	}
	return publish(stateFile, state)
}

func enabled(directory string) bool {
	_, err := os.Stat(filepath.Join(directory, "enabled"))
	return err == nil
}

func networkClient() *http.Client {
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if cert, err := os.ReadFile("/system/vendor/quasar/ca-certificates.crt"); err == nil {
		pool.AppendCertsFromPEM(cert)
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	return &http.Client{Transport: transport, Timeout: 25 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func run() error {
	once := flag.Bool("once", false, "check now and exit")
	directory := flag.String("dir", "/data/opt/fuckcensor", "index directory")
	local := flag.String("list", "", "print a local list as FKC1 and exit")
	flag.Parse()
	if *local != "" {
		data, err := os.ReadFile(*local)
		if err != nil {
			return err
		}
		entries, err := parseList(data)
		if err != nil {
			return err
		}
		_, err = os.Stdout.Write(encode(entries, false))
		return err
	}
	client := networkClient()
	if *once {
		return update(client, *directory, true)
	}
	daemon, err := lock(filepath.Join(*directory, "updater-daemon.lock"))
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return nil
	}
	if err != nil {
		return err
	}
	defer daemon.Close()
	next := time.Now().Add(30 * time.Second)
	for enabled(*directory) {
		if !time.Now().Before(next) {
			delay := 6 * time.Hour
			if err = update(client, *directory, false); err != nil {
				log.Printf("kept previous index: %v", err)
				delay = 20 * time.Minute
			}
			next = time.Now().Add(delay)
		}
		time.Sleep(10 * time.Second)
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
