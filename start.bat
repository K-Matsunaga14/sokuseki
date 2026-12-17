@echo off
rem =============================================================
rem  手元のパソコンで足跡帳を試すための起動スクリプト
rem  index.html を直接開く（file://）と、ブラウザの制限で動かないため、
rem  簡易サーバーを立ててから http://localhost:8000/ を開く
rem  終了するときは、この黒い画面を閉じる
rem =============================================================
chcp 65001 > nul
cd /d "%~dp0"
where python > nul 2>&1
if errorlevel 1 (
  echo Python が見つかりません。https://www.python.org/ からインストールしてください。
  pause
  exit /b 1
)
echo 足跡帳を http://localhost:8000/ で起動します（終了はこの画面を閉じる）
start "" http://localhost:8000/
python -m http.server 8000 --bind 127.0.0.1
