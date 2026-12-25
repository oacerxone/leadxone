<?php
/**
 * Leadxone public collector. One file for ordinary PHP hosting (PHP 7.4 or newer, PDO).
 *
 * It accepts form submissions, webhooks and unsubscribes while your computer is off, and keeps
 * them until Leadxone collects them with signed requests. It cannot read anything from Leadxone.
 */
declare(strict_types=1);
const VERSION = '1.0';
const MAX_BODY = 65536;
const MAX_QUEUE = 50000;

ini_set('display_errors', '0');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
header('Cache-Control: no-store');

class Refuse extends Exception {}
function refuse(int $status, string $message): void { throw new Refuse($message, $status); }
function json(array $data, int $status = 200): void { http_response_code($status); header('Content-Type: application/json'); echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE); }
function h(string $s): string { return htmlspecialchars($s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8'); }
function page(string $title, string $html, int $status = 200): void {
    http_response_code($status);
    header('Content-Type: text/html; charset=utf-8');
    header("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    echo '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' . h($title) . '</title><body style="font:17px/1.5 system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 24px;color:#1c2430"><h1 style="font-size:28px">' . h($title) . '</h1>' . $html . '</body></html>';
}
function config(): array {
    static $c = null;
    if ($c === null) {
        $f = __DIR__ . '/config.php';
        $c = is_file($f) ? require $f : [];
        if (!is_array($c) || strlen((string)($c['key'] ?? '')) < 32) refuse(503, 'The collector is not set up yet. Copy config.sample.php to config.php and add the key.');
    }
    return $c;
}
function db(): PDO {
    static $db = null;
    if ($db) return $db;
    $c = config();
    $dsn = (string)($c['dsn'] ?? '');
    if ($dsn === '') {
        $dir = __DIR__ . '/data';
        if (!is_dir($dir)) { mkdir($dir, 0700); file_put_contents("$dir/.htaccess", "Require all denied\n"); file_put_contents("$dir/index.html", ''); }
        // The name cannot be guessed either, for web servers that ignore .htaccess.
        $dsn = "sqlite:$dir/queue-" . substr(hash('sha256', 'file|' . $c['key']), 0, 40) . '.sqlite';
    }
    $db = new PDO($dsn, $c['user'] ?? null, $c['password'] ?? null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC, PDO::ATTR_EMULATE_PREPARES => false]);
    $lite = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite';
    if ($lite) { $db->exec('PRAGMA busy_timeout=5000'); $db->exec('PRAGMA journal_mode=WAL'); }
    $end = $lite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
    $db->exec("CREATE TABLE IF NOT EXISTS lx_queue (seq " . ($lite ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'BIGINT AUTO_INCREMENT PRIMARY KEY') . ", id VARCHAR(40) NOT NULL UNIQUE, type VARCHAR(16) NOT NULL, rkey VARCHAR(80) NOT NULL, payload " . ($lite ? 'TEXT' : 'MEDIUMTEXT') . " NOT NULL, at VARCHAR(30) NOT NULL, created BIGINT NOT NULL)$end");
    $db->exec("CREATE TABLE IF NOT EXISTS lx_nonce (nonce VARCHAR(64) PRIMARY KEY, created BIGINT NOT NULL)$end");
    $db->exec("CREATE TABLE IF NOT EXISTS lx_rate (k VARCHAR(80) PRIMARY KEY, n INT NOT NULL, created BIGINT NOT NULL)$end");
    $db->exec("CREATE TABLE IF NOT EXISTS lx_state (k VARCHAR(40) PRIMARY KEY, v " . ($lite ? 'TEXT' : 'MEDIUMTEXT') . " NOT NULL)$end");
    return $db;
}
function q(string $sql, array $args = []): PDOStatement { $s = db()->prepare($sql); $s->execute($args); return $s; }
function body(): string {
    if ((int)($_SERVER['CONTENT_LENGTH'] ?? 0) > MAX_BODY) refuse(413, 'This is too large.');
    $b = (string)file_get_contents('php://input', false, null, 0, MAX_BODY + 1);
    if (strlen($b) > MAX_BODY) refuse(413, 'This is too large.');
    return $b;
}
function visitor(): string {
    $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
    if (!empty(config()['behind_proxy']) && !empty($_SERVER['HTTP_X_FORWARDED_FOR'])) { $l = explode(',', $_SERVER['HTTP_X_FORWARDED_FOR']); $ip = trim((string)end($l)); }
    // Only a daily hash is kept, enough to recognise floods.
    return substr(hash_hmac('sha256', gmdate('Y-m-d') . $ip, config()['key']), 0, 24);
}
function limit(string $bucket, int $max, int $seconds = 60): void {
    $k = $bucket . ':' . intdiv(time(), $seconds);
    $n = q('SELECT n FROM lx_rate WHERE k=?', [$k])->fetchColumn();
    if ($n === false) { try { q('INSERT INTO lx_rate VALUES(?,1,?)', [$k, time()]); } catch (PDOException $e) { q('UPDATE lx_rate SET n=n+1 WHERE k=?', [$k]); } return; }
    if ((int)$n >= $max) refuse(429, 'Too many requests. Please try again in a minute.');
    q('UPDATE lx_rate SET n=n+1 WHERE k=?', [$k]);
}
function push(string $type, string $key, array $payload): string {
    if ((int)q('SELECT COUNT(*) FROM lx_queue')->fetchColumn() >= MAX_QUEUE) refuse(503, 'This cannot be received at the moment. Please try again later.');
    $id = bin2hex(random_bytes(16));
    q('INSERT INTO lx_queue(id,type,rkey,payload,at,created) VALUES(?,?,?,?,?,?)', [$id, $type, $key, json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE), gmdate('Y-m-d\TH:i:s\Z'), time()]);
    return $id;
}
function registry(): array { $v = q("SELECT v FROM lx_state WHERE k='registry'")->fetchColumn(); return $v ? (array)json_decode($v, true) : ['forms' => [], 'hooks' => []]; }
function cleanup(): void {
    if (random_int(1, 50) !== 1) return;
    q('DELETE FROM lx_nonce WHERE created<?', [time() - 900]);
    q('DELETE FROM lx_rate WHERE created<?', [time() - 7200]);
    q('DELETE FROM lx_queue WHERE created<?', [time() - 86400 * max(1, (int)(config()['keep_days'] ?? 30))]);
}
/** Signed requests from Leadxone. The signature covers the action, the time, a nonce and the body. */
function verified(string $action): array {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') refuse(405, 'Use POST.');
    $body = body();
    $time = (string)($_SERVER['HTTP_X_LX_TIME'] ?? ''); $nonce = (string)($_SERVER['HTTP_X_LX_NONCE'] ?? ''); $sign = (string)($_SERVER['HTTP_X_LX_SIGN'] ?? '');
    if (!ctype_digit($time) || abs(time() - (int)$time) > 300) refuse(401, 'The clocks of this server and your computer differ by more than 5 minutes.');
    if (!preg_match('/^[a-f0-9]{16,64}$/', $nonce)) refuse(401, 'The request is not signed.');
    if (!hash_equals(hash_hmac('sha256', "$action\n$time\n$nonce\n$body", config()['key']), $sign)) refuse(401, 'The key in config.php does not match Leadxone.');
    try { q('INSERT INTO lx_nonce VALUES(?,?)', [$nonce, time()]); } catch (PDOException $e) { refuse(401, 'This request was already used.'); }
    return (array)json_decode($body, true);
}
/** Links in email carry a signature, so nobody can unsubscribe others by guessing or use this as an open redirect. */
function signedLink(string $action): array {
    $t = (string)($_GET['t'] ?? ''); $u = (string)($_GET['u'] ?? ''); $s = (string)($_GET['s'] ?? '');
    if (!preg_match('/^[a-f0-9]{32}$/', $t) || !hash_equals(substr(hash_hmac('sha256', "$action|$t|$u", config()['key']), 0, 32), $s)) refuse(404, 'This link is not valid.');
    return [$t, $u];
}
function once(string $type, string $token): void { if (!q('SELECT 1 FROM lx_queue WHERE type=? AND rkey=?', [$type, $token])->fetchColumn()) push($type, $token, []); }

function submit(): void {
    $origin = (string)($_SERVER['HTTP_ORIGIN'] ?? '');
    header('Vary: Origin');
    header('Access-Control-Allow-Origin: ' . ($origin !== '' ? preg_replace('/[^\x21-\x7e]/', '', $origin) : '*'));
    header('Access-Control-Allow-Headers: content-type');
    if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(204); return; }
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') refuse(405, 'Use POST.');
    $key = (string)($_GET['f'] ?? ''); $form = null;
    foreach (registry()['forms'] as $f) if (hash_equals((string)$f['key'], $key)) $form = $f;
    if (!$form) refuse(404, 'This form is not active.');
    if ($origin !== '' && $origin !== 'null' && !empty($form['origins']) && !in_array($origin, $form['origins'], true)) refuse(403, 'This form does not accept submissions from this website.');
    $who = visitor();
    limit("f:$who", 10);
    limit('f:all', 600);
    $raw = body();
    $plain = stripos((string)($_SERVER['CONTENT_TYPE'] ?? ''), 'application/x-www-form-urlencoded') === 0 || stripos((string)($_SERVER['CONTENT_TYPE'] ?? ''), 'multipart/form-data') === 0;
    $in = $plain ? ['data' => $_POST] : json_decode($raw, true);
    if (!is_array($in) || !is_array($in['data'] ?? null)) refuse(400, 'The submission could not be read.');
    $flat = function ($a, int $max, int $len): array { $o = []; foreach ((array)$a as $k => $v) if (is_scalar($v) && count($o) < $max) $o[substr((string)$k, 0, 80)] = mb_substr((string)$v, 0, $len); return $o; };
    $data = $flat($in['data'], 60, 5000);
    if (!$data) refuse(400, 'The submission is empty.');
    $payload = ['data' => $data, 'attribution' => $flat($in['attribution'] ?? [], 20, 500), 'ip' => $who];
    if (is_numeric($in['elapsed'] ?? null)) $payload['elapsed'] = (int)$in['elapsed'];
    push('form', $key, $payload);
    if (!$plain) { json(['ok' => true]); return; }
    if (!empty($form['redirect'])) { header('Location: ' . str_replace(["\r", "\n"], '', $form['redirect']), true, 303); return; }
    page('Thank you', '<p>' . h($form['success'] ?: 'We will be in touch soon.') . '</p>');
}
function hook(): void {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') refuse(405, 'Use POST.');
    $key = (string)($_GET['k'] ?? '');
    if (!in_array($key, registry()['hooks'], true)) refuse(404, 'This webhook does not exist.');
    limit("h:$key", 300);
    $raw = body(); $b = json_decode($raw, true);
    push('hook', $key, ['body' => $b === null ? ($_POST ?: ['text' => $raw]) : $b]);
    json(['ok' => true]);
}

try {
    $a = (string)($_GET['a'] ?? '');
    config();
    cleanup();
    switch ($a) {
        case 'submit': submit(); break;
        case 'hook': hook(); break;
        case 'u':
            [$t] = signedLink('u');
            if ($_SERVER['REQUEST_METHOD'] === 'POST') { once('unsubscribe', $t); page('You are unsubscribed', '<p>You will not receive any more of these emails.</p>'); break; }
            // Opening the link is not enough, because mail scanners open every link.
            page('Unsubscribe?', '<p>You will not receive any more marketing email from this sender.</p><form method="post"><button style="font:inherit;font-weight:600;padding:10px 20px;border:0;border-radius:6px;background:#1c2430;color:#fff;cursor:pointer">Unsubscribe</button></form>');
            break;
        case 'o':
            [$t] = signedLink('o'); once('open', $t);
            header('Content-Type: image/gif'); echo base64_decode('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
            break;
        case 'c':
            [$t, $u] = signedLink('c');
            if (!preg_match('#^https?://#i', $u)) refuse(404, 'This link is not valid.');
            once('click', $t);
            header('Location: ' . str_replace(["\r", "\n"], '', $u), true, 302);
            break;
        case 'ping': verified('ping'); json(['ok' => true, 'version' => VERSION, 'queued' => (int)q('SELECT COUNT(*) FROM lx_queue')->fetchColumn()]); break;
        case 'config':
            $b = verified('config');
            $v = json_encode(['forms' => array_values((array)($b['forms'] ?? [])), 'hooks' => array_values((array)($b['hooks'] ?? []))]);
            q("DELETE FROM lx_state WHERE k='registry'"); q("INSERT INTO lx_state VALUES('registry',?)", [$v]);
            json(['ok' => true]);
            break;
        case 'pull':
            $b = verified('pull'); $n = min(200, max(1, (int)($b['limit'] ?? 100)));
            $rows = q('SELECT id,type,rkey,payload,at FROM lx_queue ORDER BY seq LIMIT ' . ($n + 1))->fetchAll();
            json(['ok' => true, 'items' => array_map(fn($r) => ['id' => $r['id'], 'type' => $r['type'], 'key' => $r['rkey'], 'payload' => json_decode($r['payload']), 'at' => $r['at']], array_slice($rows, 0, $n)), 'more' => count($rows) > $n]);
            break;
        case 'ack':
            $b = verified('ack');
            foreach (array_slice((array)($b['ids'] ?? []), 0, 500) as $id) q('DELETE FROM lx_queue WHERE id=?', [(string)$id]);
            json(['ok' => true]);
            break;
        default: json(['ok' => false, 'error' => 'Leadxone collector'], 404);
    }
} catch (Refuse $e) {
    if (in_array($a ?? '', ['u', 'o', 'c'], true)) page('This did not work', '<p>' . h($e->getMessage()) . '</p>', $e->getCode());
    else json(['ok' => false, 'error' => $e->getMessage()], $e->getCode());
} catch (Throwable $e) {
    error_log('Leadxone collector: ' . $e->getMessage());
    json(['ok' => false, 'error' => 'The collector has an internal problem. See the PHP error log.'], 500);
}
