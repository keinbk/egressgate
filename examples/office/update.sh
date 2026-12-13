#!/bin/bash
# Обновление офиса на ASUS: git pull + перезапуск 10 служб.
# Запускается в контейнере 110: bash /opt/egress-office/examples/office/update.sh
set -e
CODE=/opt/egress-office
cd "$CODE"
echo "--- было ---"
git log --oneline -1
git pull --ff-only origin main
echo "--- стало ---"
git log --oneline -1
for u in $(systemctl list-units --type=service --no-pager | awk '/office-/{print $1}'); do
  systemctl restart "$u"
done
echo "--- службы ---"
systemctl list-units --type=service --no-pager | grep -c 'office-.*active running'
