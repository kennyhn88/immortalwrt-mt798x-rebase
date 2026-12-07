<?php
/**
 * 访客网络强制门户 (Captive Portal)
 * 仅服务于 br-guest 网桥 (192.168.88.0/24)
 *
 * 页面三段式布局（上 → 下）：
 *   1. 顶部横幅（单张）：来自 /www/portal/image.txt（外部 URL 或本地 /xxx.png）
 *   2. 中部文字（须知正文）：来自 /www/portal/body.html
 *   3. 底部轮播（多张）：来自 /www/portal/images.txt（每行一个路径），
 *      当“轮播图片”开启且多于 1 张时自动一张张轮播
 *
 * - 未确认访客的所有 TCP 已被 nft 规则 DNAT 到本服务器 (192.168.88.1:8000)
 * - 访客阅读须知后点击「确认」，其 IP 被写入 nft set `guest_allowed`
 *   （超时时长来自 UCI guestportal.portal.expire，默认 24 小时）
 * - 标题/正文/图片由 /www/portal 下的内容文件提供，可在 LuCI 可视化编辑
 * - 本地图片由本脚本代为输出（realpath 防穿越 + 图片类型白名单），不依赖外部服务器
 *
 * 仅使用 PHP 核心函数，不依赖 filter/ctype 等扩展。
 */

$ROOT          = '/www/portal';
$NFT_TABLE     = 'inet fw4';
$NFT_SET       = 'guest_allowed';
$TITLE_FILE    = $ROOT . '/title.txt';
$BODY_FILE     = $ROOT . '/body.html';
$IMAGE_FILE    = $ROOT . '/image.txt';     // 顶部横幅（单张）
$IMG_LIST_FILE = $ROOT . '/images.txt';    // 底部轮播（多张，每行一个）

$DEFAULT_TITLE = '欢迎使用访客网络';
$DEFAULT_BODY  = <<<HTML
      <p class="sub">Guest Wi-Fi · 请先阅读以下须知</p>
      <div class="card">
        <ul>
          <li>本网络为开放式访客网络，请勿传输账号、密码等敏感信息。</li>
          <li>请遵守国家法律法规与网络安全相关规定，合法使用网络。</li>
          <li>使用后网络将自动断开，需重新确认方可再次上网。</li>
          <li>如有问题，请联系网络管理员。</li>
        </ul>
      </div>
HTML;

$MIME_MAP = array(
    'png'  => 'image/png',
    'jpg'  => 'image/jpeg',
    'jpeg' => 'image/jpeg',
    'gif'  => 'image/gif',
    'webp' => 'image/webp',
    'svg'  => 'image/svg+xml',
);

function is_ipv4($ip) {
    if (!is_string($ip) || $ip === '') return false;
    if (strpos($ip, ':') !== false) return false;
    $parts = explode('.', $ip);
    if (count($parts) !== 4) return false;
    foreach ($parts as $p) {
        $len = strlen($p);
        if ($len === 0 || $len > 3) return false;
        for ($i = 0; $i < $len; $i++) {
            $c = ord($p[$i]);
            if ($c < 48 || $c > 57) return false;
        }
        if ((int)$p > 255) return false;
    }
    return true;
}

function client_ip() {
    $ip = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '';
    return is_ipv4($ip) ? $ip : '';
}

function get_expire() {
    $out = array();
    @exec("uci -q get guestportal.portal.expire", $out);
    $v = trim(implode('', $out));
    $n = intval($v);
    if ($n < 1) $n = 24;
    if ($n > 8760) $n = 8760;
    return $n;
}

function read_file($p) {
    if (!is_file($p)) return false;
    $s = @file_get_contents($p);
    return ($s === false) ? false : $s;
}

function get_title() {
    global $DEFAULT_TITLE;
    $t = read_file('/www/portal/title.txt');
    $t = ($t === false) ? $DEFAULT_TITLE : trim($t);
    return $t === '' ? $DEFAULT_TITLE : $t;
}

function get_body() {
    global $DEFAULT_BODY;
    $b = read_file('/www/portal/body.html');
    return ($b === false || $b === '') ? $DEFAULT_BODY : $b;
}

// 顶部横幅：单张。本地路径需文件存在，否则视为无（避免裂图）
function get_top_image() {
    global $ROOT;
    $i = read_file('/www/portal/image.txt');
    if ($i === false) return '';
    $i = trim($i);
    if ($i === '') return '';
    if ($i[0] === '/') {
        $real = realpath($ROOT . $i);
        if ($real === false || !is_file($real)) return '';
    }
    return $i;
}

// 底部轮播：返回经过校验的图片路径数组（本地文件不存在的丢弃）
function get_gallery() {
    global $ROOT;
    $out = array();
    $lines = @file('/www/portal/images.txt', FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    if ($lines) {
        foreach ($lines as $ln) {
            $ln = trim($ln);
            if ($ln === '') continue;
            if ($ln[0] === '/') {
                $real = realpath($ROOT . $ln);
                if ($real === false || !is_file($real)) continue;
            }
            $out[] = $ln;
        }
    }
    return $out;
}

function get_carousel() {
    $out = array();
    @exec("uci -q get guestportal.portal.carousel", $out);
    return trim(implode('', $out)) === '1';
}

function get_bgcolor() {
    $out = array();
    @exec("uci -q get guestportal.portal.bg_color", $out);
    $c = trim(implode('', $out));
    if (!preg_match('/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/', $c)) {
        $c = '#ffffff';
    }
    return $c;
}

function get_redirect() {
    $out = array();
    @exec("uci -q get guestportal.portal.redirect", $out);
    $u = trim(implode('', $out));
    // 防注入：去掉换行与空字符
    return str_replace(array("\r", "\n", "\0"), '', $u);
}

function get_border() {
    $out = array();
    @exec("uci -q get guestportal.portal.show_border", $out);
    $v = trim(implode('', $out));
    return $v !== '0';   // 默认显示（true）
}

function get_interval() {
    $out = array();
    @exec("uci -q get guestportal.portal.carousel_interval", $out);
    $v = trim(implode('', $out));
    $n = intval($v);
    if ($n < 1) $n = 5;
    if ($n > 60) $n = 60;
    return $n;
}

function allow_client($ip, $expire) {
    global $NFT_TABLE, $NFT_SET;
    $ip = escapeshellarg($ip);
    @exec("nft add element $NFT_TABLE $NFT_SET { $ip timeout {$expire}h } 2>/dev/null");
}

function serve_static($path) {
    global $ROOT, $MIME_MAP;
    $real = realpath($path);
    $root_real = realpath($ROOT);
    if ($real === false || $root_real === false ||
        strpos($real, $root_real . '/') !== 0 || !is_file($real)) {
        // 文件不存在时直接以 200 返回门户页，而不是 302 跳转。
        //
        // 原因：iOS/Android/macOS 的联网探测（captive.apple.com/hotspot-detect.html、
        // connectivitycheck.gstatic.com/generate_204 等）只有在收到“非预期响应”时
        // 才会弹认证窗。302 重定向在部分 iOS 版本下不会被探测逻辑跟随，导致 iPhone
        // 完全不弹窗（Mac/安卓会跟随所以正常）。直接返回 200 的门户页（正文不含
        // Success）可让所有平台可靠地触发 captive portal。404 更不能返回（会被判
        // 为“无互联网”且不弹窗）。
        send_notice();
        exit;
    }
    $ext = strtolower(pathinfo($real, PATHINFO_EXTENSION));
    // 仅允许图片类型输出，避免 /www/portal 下的内容文件(title.txt/body.html 等)被外部读取
    if (!isset($MIME_MAP[$ext])) {
        header('HTTP/1.0 404 Not Found');
        return;
    }
    $mime = $MIME_MAP[$ext];
    header('Content-Type: ' . $mime);
    header('Cache-Control: public, max-age=3600');
    readfile($real);
}

$request_path = parse_url(isset($_SERVER['REQUEST_URI']) ? $_SERVER['REQUEST_URI'] : '/', PHP_URL_PATH);
$ip = client_ip();

if ($request_path === '/confirm' && $ip !== '') {
    allow_client($ip, get_expire());
    send_success($ip);
    exit;
}

// 静态资源（如 /xxx.png）由本脚本代为输出，避免依赖外部服务器
if ($request_path !== '/' && $request_path !== '/index.php') {
    serve_static($ROOT . $request_path);
    exit;
}

send_notice();
exit;

function send_notice() {
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    $title = htmlspecialchars(get_title(), ENT_QUOTES, 'UTF-8');

    // 1) 顶部横幅（单张）
    $top = get_top_image();
    $top_html = $top !== ''
        ? '<div class="banner top"><img src="' . htmlspecialchars($top, ENT_QUOTES, 'UTF-8') . '" alt="banner"></div>'
        : '';

    // 2) 中部文字
    $body = get_body();

    // 3) 底部轮播（多张）：苹果官网风格 —— 默认自动无缝轮播、下方小圆点（当前为长条）、可暂停/播放、可手动滑动
    $gallery = get_gallery();
    $interval_ms = get_interval() * 1000;
    $carousel_html = '';
    if (!empty($gallery)) {
        $cnt = count($gallery);
        if ($cnt > 1 && get_carousel()) {
            $items = '';
            $dots  = '';
            foreach ($gallery as $i => $p) {
                $items .= '<img class="slide" src="' . htmlspecialchars($p, ENT_QUOTES, 'UTF-8') . '" alt="banner" draggable="false">';
                $dots  .= '<button type="button" class="dot' . ($i === 0 ? ' active' : '') . '" data-i="' . $i . '" aria-label="第' . ($i + 1) . '张"></button>';
            }
            // 末尾追加第一张的克隆，实现“无缝循环”：滑到最后一张后继续向左滑回第一张，不会反向倒带
            $items .= '<img class="slide" src="' . htmlspecialchars($gallery[0], ENT_QUOTES, 'UTF-8') . '" alt="banner" draggable="false">';
            $carousel_html =
                '<div class="carousel" id="cpCarousel">' .
                  '<div class="viewport"><div class="track" id="cpTrack">' . $items . '</div></div>' .
                  '<div class="dots">' . $dots . '</div>' .
                  '<button type="button" class="pp" id="cpPlayPause" aria-label="暂停或播放">&#10073;&#10073;</button>' .
                '</div>' .
                '<script>(function(){var box=document.getElementById("cpCarousel");if(!box)return;' .
                'var track=document.getElementById("cpTrack");var dots=box.querySelectorAll(".dot");' .
                'var n=dots.length;var idx=0,playing=true,timer=null,wd=0;var pp=document.getElementById("cpPlayPause");' .
                'var PLAY="&#9654;",PAUSE="&#10073;&#10073;";' .
                'function snap0(){if(idx===n&&!active){track.style.transition="none";idx=0;track.style.transform="translateX(0%)";void track.offsetWidth;track.style.transition="";}}' .
                'function show(i,anim){if(anim===false)track.style.transition="none";else track.style.transition="";idx=i;' .
                'track.style.transform="translateX("+(-i*100)+"%)";var di=((i%n)+n)%n;' .
                'for(var k=0;k<n;k++){dots[k].classList.toggle("active",k===di);}' .
                'if(i>=n)setTimeout(snap0,600);' .
                'if(anim===false){void track.offsetWidth;track.style.transition="";}}' .
                'function step(){if(idx>=n)show(0,false);else show(idx+1);}' .
                'function start(){if(timer)return;playing=true;timer=setInterval(step,' . $interval_ms . ');pp.innerHTML=PAUSE;}' .
                'function stop(){playing=false;if(timer){clearInterval(timer);timer=null;}pp.innerHTML=PLAY;}' .
                'pp.addEventListener("click",function(){if(playing)stop();else start();});' .
                'function goto(i){if(idx===n){show(0,false);requestAnimationFrame(function(){show(i);});}else show(i);}' .
                'for(var d=0;d<n;d++){(function(i){dots[d].addEventListener("click",function(){stop();goto(i);start();});})(d);}' .
                'var sx=0,sIdx=0,active=false,tp=false;' .
                'function tStart(x,e){if(e&&e.target&&e.target.closest&&e.target.closest(".pp,.dot"))return;' .
                'if(idx>=n){track.style.transition="none";idx=0;track.style.transform="translateX(0%)";void track.offsetWidth;}' .
                'var r=box.getBoundingClientRect();wd=r.width;sx=x;sIdx=idx;tp=false;active=true;stop();track.style.transition="none";}' .
                'function tMove(x){if(!active)return;var pct=(x-sx)/wd*100;' .
                'if(!tp&&sIdx===0&&pct>0){tp=true;sIdx=n;}' .
                'var raw=-sIdx*100+pct;' .
                'if(!tp&&raw>0)raw=raw*0.32;if(raw<-n*100)raw=(-n*100)+(raw+n*100)*0.32;track.style.transform="translateX("+raw+"%)";}' .
                'function tEnd(x){if(!active)return;active=false;var moved=(sx-x)/wd*100;var tgt=sIdx;' .
                'if(moved>18)tgt=sIdx+1;else if(moved<-18)tgt=sIdx-1;tgt=Math.max(0,Math.min(n,tgt));show(tgt);start();}' .
                'box.addEventListener("touchstart",function(e){if(e.touches.length)tStart(e.touches[0].clientX,e);},{passive:true});' .
                'box.addEventListener("touchmove",function(e){if(e.touches.length)tMove(e.touches[0].clientX);},{passive:true});' .
                'box.addEventListener("touchend",function(e){var x=e.changedTouches&&e.changedTouches[0]?e.changedTouches[0].clientX:sx;tEnd(x);},{passive:true});' .
                'box.addEventListener("mousedown",function(e){tStart(e.clientX,e);});' .
                'window.addEventListener("mousemove",function(e){if(active)tMove(e.clientX);});' .
                'window.addEventListener("mouseup",function(e){if(active)tEnd(e.clientX);});' .
                'start();})();</script>';
        } else {
            $src = htmlspecialchars($gallery[0], ENT_QUOTES, 'UTF-8');
            $carousel_html = '<div class="carousel"><div class="viewport"><img class="slide" src="' . $src . '" alt="banner" draggable="false"></div></div>';
        }
    }

    $full = $top_html . $body . $carousel_html . '
      <script>
      // 轮播区高度以“最矮一张图”为准：图片加载后按 naturalWidth/Height 计算
      // 各图在当前宽度下的显示高度，取最小值写入 viewport；偏高的图由
      // object-fit:cover + object-position:center 以上下居中方式裁掉顶底。
      (function(){
        function fitH(){
          var vps=document.querySelectorAll(".carousel .viewport");
          for(var i=0;i<vps.length;i++){
            var vp=vps[i],w=vp.clientWidth;if(!w)continue;
            var ims=vp.querySelectorAll("img.slide"),minH=0,first=true;
            for(var j=0;j<ims.length;j++){
              var im=ims[j];
              if(!im.naturalWidth||!im.naturalHeight)continue;
              var h=w*im.naturalHeight/im.naturalWidth;
              if(first||h<minH){minH=h;first=false;}
            }
            if(!first)vp.style.height=Math.round(minH)+"px";
          }
        }
        window.addEventListener("resize",fitH);
        window.addEventListener("load",fitH);
        setTimeout(fitH,0);
        var ims=document.querySelectorAll(".carousel img.slide");
        for(var k=0;k<ims.length;k++){ims[k].addEventListener("load",fitH);}
      })();
      </script>
      <form method="get" action="/confirm">
        <button type="submit">我已阅读并确认上网</button>
      </form>';
    echo page($title, $full, '');
}

function send_success($ip) {
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    $exp  = get_expire();
    $safe = htmlspecialchars($ip, ENT_QUOTES, 'UTF-8');
    // 认证后跳转：读取 LuCI 里配置的网址，留空则不自动跳转
    $r = get_redirect();
    $jump = $r !== ''
        ? '<script>setTimeout(function(){window.location.href=' . json_encode($r) . ';},4000);</script>'
        : '';
    $body = '
      <h1>已成功连接</h1>
      <p class="sub">您现在可以正常上网了</p>
      <div class="card ok">
        <p>本机地址：<b>' . $safe . '</b></p>
        <p>本次授权有效期约 ' . $exp . ' 小时，到期后将需要重新确认。</p>
      </div>
      <p class="tip">如页面未自动跳转，请手动刷新浏览器或打开任意网页。</p>' . $jump;
    echo page('已成功连接', $body, 'ok');
}

function page($title, $body, $cls = '') {
    $bg     = get_bgcolor();
    $border = get_border();
    $bodyPad   = $border ? '24px' : '0';
    $wrapStyle = $border
        ? 'width:100%;max-width:420px;background:#fff;border:1px solid #e3e9f2;border-radius:20px;padding:32px 26px;box-shadow:0 10px 30px rgba(0,0,0,.08)'
        : 'width:100%;max-width:none;background:transparent;border:0;border-radius:0;box-shadow:none;padding:14px';
    return '<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>' . htmlspecialchars($title, ENT_QUOTES, 'UTF-8') . ' · 上网须知</title>
<style>
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  html,body{margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
       background:' . htmlspecialchars($bg, ENT_QUOTES, 'UTF-8') . ';min-height:100vh;
       display:flex;align-items:center;justify-content:center;padding:' . $bodyPad . ';color:#1c1c1e}
  .wrap{' . $wrapStyle . '}
  h1{font-size:23px;margin:0 0 4px;color:#0b3d91}
  .sub{color:#8a8f98;margin:0 0 20px;font-size:14px}
  .banner{margin:0 0 18px;border-radius:14px;overflow:hidden;background:#eef3fb}
  .banner img{display:block;width:100%;height:auto}
  .carousel{position:relative;margin:18px 0 22px;border-radius:16px;overflow:hidden;background:#000;touch-action:pan-y;user-select:none;-webkit-user-select:none}
  .carousel .viewport{position:relative;width:100%;aspect-ratio:16/9;overflow:hidden}
  .carousel .viewport::after{content:"";position:absolute;left:0;right:0;bottom:0;height:36%;z-index:2;pointer-events:none;
                background:linear-gradient(to top,rgba(0,0,0,.5),rgba(0,0,0,0))}
  .carousel .track{display:flex;height:100%;transition:transform .55s cubic-bezier(.22,.61,.36,1);will-change:transform}
  .carousel .slide{flex:0 0 100%;width:100%;height:100%;object-fit:cover;object-position:center;display:block;-webkit-user-drag:none}
  .carousel .dots{position:absolute;bottom:11px;left:0;right:0;display:flex;gap:7px;justify-content:center;z-index:3}
  .carousel .dot{width:7px;height:7px;padding:0;border:0;border-radius:50%;background:rgba(255,255,255,.4);cursor:pointer;
                transition:width .3s cubic-bezier(.22,.61,.36,1),background .3s}
  .carousel .dot.active{background:#fff;width:20px;border-radius:4px}
  .carousel .pp{position:absolute;top:10px;right:10px;z-index:3;width:36px;height:36px;border:0;border-radius:50%;
                background:rgba(0,0,0,.32);color:#fff;font-size:15px;cursor:pointer;display:flex;align-items:center;justify-content:center;
                backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}
  .carousel .pp:active{background:rgba(0,0,0,.5)}
  .card{background:#f4f7fb;border:1px solid #e3e9f2;border-radius:14px;padding:16px 18px;margin-bottom:22px}
  .card.ok{background:#eafaf0;border-color:#bfe9cd}
  .card ul{margin:0;padding-left:20px;line-height:1.9;font-size:14.5px;color:#3a3f47}
  .card p{margin:6px 0;font-size:14.5px}
  button{width:100%;border:0;border-radius:14px;padding:15px;font-size:16px;font-weight:600;
          color:#fff;background:linear-gradient(135deg,#1f6feb,#0b3d91);cursor:pointer}
  button:active{transform:scale(.985)}
  .tip{color:#8a8f98;font-size:12.5px;text-align:center;margin:14px 0 0}
</style>
</head>
<body>
  <div class="wrap ' . $cls . '">
    ' . $body . '
  </div>
</body>
</html>';
}
