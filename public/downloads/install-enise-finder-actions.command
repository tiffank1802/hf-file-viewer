#!/usr/bin/env bash
set -euo pipefail

SERVICES_DIR="${HOME}/Library/Services"
OFFLINE_ROOT="${HOME}/Documents/ENISE-Hors-Ligne"
MAX_BYTES=$((100 * 1024 * 1024))

mkdir -p "${SERVICES_DIR}" "${OFFLINE_ROOT}"

create_workflow() {
  local name="$1"
  local script_body="$2"
  local wf_dir="${SERVICES_DIR}/${name}.workflow"
  local contents_dir="${wf_dir}/Contents"

  rm -rf "${wf_dir}"
  mkdir -p "${contents_dir}"

  cat > "${contents_dir}/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>${name}</string>
			</dict>
			<key>NSMessage</key>
			<string>runWorkflowAsService</string>
			<key>NSRequiredContext</key>
			<dict>
				<key>NSApplicationIdentifier</key>
				<string>com.apple.finder</string>
			</dict>
			<key>NSSendFileTypes</key>
			<array>
				<string>public.item</string>
			</array>
		</dict>
	</array>
</dict>
</plist>
EOF

  # Escape XML special characters for document.wflow
  local escaped_script
  escaped_script="$(printf '%s' "${script_body}" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')"

  cat > "${contents_dir}/document.wflow" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AMApplicationBuild</key>
	<string>523</string>
	<key>AMApplicationVersion</key>
	<string>2.10</string>
	<key>AMDocumentVersion</key>
	<string>2</string>
	<key>actions</key>
	<array>
		<dict>
			<key>action</key>
			<dict>
				<key>AMAccepts</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Optional</key>
					<true/>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>AMActionVersion</key>
				<string>2.0.3</string>
				<key>AMApplication</key>
				<array>
					<string>Automator</string>
				</array>
				<key>AMParameterProperties</key>
				<dict>
					<key>COMMAND_STRING</key>
					<dict/>
					<key>CheckedForUserDefaultShell</key>
					<dict/>
					<key>inputMethod</key>
					<dict/>
					<key>shell</key>
					<dict/>
					<key>source</key>
					<dict/>
				</dict>
				<key>AMProvides</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>ActionBundlePath</key>
				<string>/System/Library/Automator/Run Shell Script.action</string>
				<key>ActionName</key>
				<string>Exécuter un script Shell</string>
				<key>ActionParameters</key>
				<dict>
					<key>COMMAND_STRING</key>
					<string>${escaped_script}</string>
					<key>CheckedForUserDefaultShell</key>
					<true/>
					<key>inputMethod</key>
					<integer>1</integer>
					<key>shell</key>
					<string>/bin/bash</string>
					<key>source</key>
					<string></string>
				</dict>
				<key>BundleIdentifier</key>
				<string>com.apple.RunShellScript</string>
				<key>CFBundleVersion</key>
				<string>2.0.3</string>
				<key>CanShowSelectedItemsWhenRun</key>
				<false/>
				<key>CanShowWhenRun</key>
				<true/>
				<key>Category</key>
				<array>
					<string>AMCategoryUtilities</string>
				</array>
				<key>Class Name</key>
				<string>RunShellScriptAction</string>
				<key>InputUUID</key>
				<string>11111111-1111-1111-1111-111111111111</string>
				<key>Keywords</key>
				<array>
					<string>Shell</string>
					<string>Script</string>
				</array>
				<key>OutputUUID</key>
				<string>22222222-2222-2222-2222-222222222222</string>
				<key>UUID</key>
				<string>33333333-3333-3333-3333-333333333333</string>
				<key>UnlocalizedApplications</key>
				<array>
					<string>Automator</string>
				</array>
				<key>arguments</key>
				<dict/>
				<key>isViewVisible</key>
				<integer>1</integer>
				<key>location</key>
				<string>309.000000:253.000000</string>
				<key>nibPath</key>
				<string>/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib</string>
			</dict>
			<key>isViewVisible</key>
			<integer>1</integer>
		</dict>
	</array>
	<key>connectors</key>
	<dict/>
	<key>workflowMetaData</key>
	<dict>
		<key>applicationBundleID</key>
		<string>com.apple.finder</string>
		<key>applicationBundleIDsByPath</key>
		<dict>
			<key>/System/Library/CoreServices/Finder.app</key>
			<string>com.apple.finder</string>
		</dict>
		<key>applicationPath</key>
		<string>/System/Library/CoreServices/Finder.app</string>
		<key>applicationPaths</key>
		<array>
			<string>/System/Library/CoreServices/Finder.app</string>
		</array>
		<key>inputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>outputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>presentationMode</key>
		<integer>15</integer>
		<key>serviceApplicationBundleID</key>
		<string>com.apple.finder</string>
		<key>serviceApplicationPath</key>
		<string>/System/Library/CoreServices/Finder.app</string>
		<key>serviceInputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>serviceOutputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>serviceProcessesInput</key>
		<integer>0</integer>
		<key>systemImageName</key>
		<string>NSActionTemplate</string>
		<key>useAutomaticInputType</key>
		<integer>0</integer>
		<key>workflowTypeIdentifier</key>
		<string>com.apple.Automator.servicesMenu</string>
	</dict>
</dict>
</plist>
EOF
}

SAVE_SCRIPT='OFFLINE_ROOT="${HOME}/Documents/ENISE-Hors-Ligne"
MAX_BYTES=104857600
mkdir -p "${OFFLINE_ROOT}"
saved=0
skipped=0

for src in "$@"; do
  [ -e "${src}" ] || continue
  case "${src}" in
    /Volumes/*/*)
      rel="${src#/Volumes/*/}"
      ;;
    *)
      rel="$(basename "${src}")"
      ;;
  esac
  dest="${OFFLINE_ROOT}/${rel}"
  if [ -f "${src}" ]; then
    size=$(stat -f%z "${src}" 2>/dev/null || echo 0)
    if [ "${size}" -gt "${MAX_BYTES}" ]; then
      skipped=$((skipped + 1))
      continue
    fi
    mkdir -p "$(dirname "${dest}")"
    rsync -a -- "${src}" "${dest}"
    saved=$((saved + 1))
  elif [ -d "${src}" ]; then
    mkdir -p "${dest}"
    rsync -a --max-size=100m -- "${src}/" "${dest}/"
    saved=$((saved + 1))
  fi
done

msg="${saved} élément(s) enregistré(s) dans ~/Documents/ENISE-Hors-Ligne"
if [ "${skipped}" -gt 0 ]; then
  msg="${msg} (${skipped} ignoré(s) > 100 Mo)"
fi
osascript -e "display notification \"${msg}\" with title \"ENISE Docs — Hors ligne\""'

REMOVE_SCRIPT='OFFLINE_ROOT="${HOME}/Documents/ENISE-Hors-Ligne"
removed=0

for src in "$@"; do
  case "${src}" in
    "${OFFLINE_ROOT}"/*)
      target="${src}"
      ;;
    /Volumes/*/*)
      rel="${src#/Volumes/*/}"
      target="${OFFLINE_ROOT}/${rel}"
      ;;
    *)
      target="${OFFLINE_ROOT}/$(basename "${src}")"
      ;;
  esac
  if [ -e "${target}" ]; then
    rm -rf -- "${target}"
    removed=$((removed + 1))
  fi
done

osascript -e "display notification \"${removed} copie(s) locale(s) retirée(s)\" with title \"ENISE Docs — Hors ligne\""'

create_workflow "ENISE Docs — Rendre disponible hors ligne" "${SAVE_SCRIPT}"
create_workflow "ENISE Docs — Retirer du mode hors ligne" "${REMOVE_SCRIPT}"

/System/Library/CoreServices/pbs -flush 2>/dev/null || true
echo "✅ Actions rapides Finder installées dans ${SERVICES_DIR}"
echo "📁 Dossier hors ligne : ${OFFLINE_ROOT}"
echo "ℹ️  Clic droit sur un fichier/dossier dans le Finder -> Actions rapides -> ENISE Docs — Rendre disponible hors ligne"
