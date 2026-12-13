#!/bin/bash
# Обновление офиса на ASUS: забрать код и перезапустить службы.
# Запускается в контейнере 110: bash /opt/egress-office/examples/office/update.sh
#
# Почему не git pull: историю проекта чистили от личных данных (Р-234) и делали
# force push. После такой перезаписи fast-forward невозможен, поэтому забираем
# fetch + reset --hard: код берём ровно тот, что на сервере. Своих правок в коде
# офиса быть не должно — реквизиты и настройки живут в company.json и env.
set -e
CODE=/opt/egress-office
cd "$CODE"
echo "--- было ---"
git log --oneline -1
git fetch --prune origin
git reset --hard origin/main
echo "--- стало ---"
git log --oneline -1
for u in $(systemctl list-units --type=service --no-pager | awk '/office-/{print $1}'); do
  systemctl restart "$u"
done
echo "--- службы ---"
systemctl list-units --type=service --no-pager | grep -c 'office-.*active running'
