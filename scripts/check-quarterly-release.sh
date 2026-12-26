#!/usr/bin/env bash
set -euo pipefail

# Scheduled discovery must not rebuild an existing release. Draft releases
# also count: a held draft needs review. Manual builds must use an unused tag.
event_name="${1:?event name required}"
repository="${2:?owner/repository required}"
tag="${3:?release tag required}"
target_sha="${4:-}"
mode="${5:-check}"
case "$mode" in
  check) ;;
  reserve|require|verify)
    if [[ -z "$target_sha" ]]; then
      echo "::error::Tag $mode requires the exact build commit" >&2
      exit 1
    fi ;;
  *) echo "::error::Unknown release gate mode: $mode" >&2; exit 1 ;;
esac

# GraphQL variables must remain literal; gh supplies their values separately.
# shellcheck disable=SC2016
response="$(gh api graphql \
  -f query='query($owner:String!,$name:String!,$tag:String!,$ref:String!){repository(owner:$owner,name:$name){release(tagName:$tag){url isDraft} ref(qualifiedName:$ref){target{__typename oid ... on Tag{target{__typename oid}}}}}}' \
  -f owner="${repository%%/*}" -f name="${repository#*/}" -f tag="$tag" -f ref="refs/tags/$tag")"
# Fail closed on API errors or an inaccessible repository. Only a successful
# query returning release:null means that this quarter has not been built.
release_url="$(jq -er '
  if (.errors | length) > 0 or .data.repository == null or
     (.data.repository | has("release") | not) then
    error("Cannot determine whether the quarterly release exists")
  elif .data.repository.release == null then ""
  else .data.repository.release.url | select(type == "string" and length > 0)
  end' <<< "$response")"

# A failed quarterly run may reserve the base tag before a repair publishes an
# unused patch tag. That patch (including a held draft) completes the scheduled
# quarter too; never retry the abandoned base tag or move it to another commit.
if [[ -z "$release_url" && "$event_name" == schedule && "$mode" != verify &&
      "$tag" =~ ^v[0-9]{4}\.(02|05|08|11)$ ]]; then
  releases="$(gh api --paginate --slurp "repos/$repository/releases?per_page=100")"
  release_url="$(jq -er --arg tag "$tag" '
    if type != "array" or length == 0 or any(.[]; type != "array") then
      error("Cannot determine whether a quarterly patch release exists")
    else
      [.[][] |
        if (.tag_name | type) != "string" or
           (.html_url | type) != "string" or (.html_url | length) == 0 or
           (.draft | type) != "boolean" then
          error("Invalid release metadata")
        else . end |
        select(.tag_name | startswith($tag + ".")) |
        select(.tag_name | ltrimstr($tag + ".") | test("^[1-9][0-9]*$")) |
        .html_url] | first // ""
    end' <<< "$releases")"
fi

if [[ -n "$release_url" && "$mode" != verify ]]; then
  if [[ "$event_name" == "schedule" ]]; then
    echo "::notice::Skipping scheduled build: release already exists at $release_url" >&2
    echo 'build_required=false'
    exit 0
  fi
  echo "::error::Release already exists at $release_url. Review the existing release or choose an unused patch version; it will not be overwritten." >&2
  exit 1
fi

if [[ -n "$target_sha" ]]; then
  tag_commit="$(jq -er '
    .data.repository |
    if (has("ref") | not) then error("Cannot check the release tag")
    elif .ref == null then ""
    elif .ref.target.__typename == "Commit" then .ref.target.oid
    elif .ref.target.__typename == "Tag" and .ref.target.target.__typename == "Commit"
      then .ref.target.target.oid
    else error("Release tag does not resolve to a commit") end |
    select(type == "string")' <<< "$response")"
  if [[ -n "$tag_commit" && "$tag_commit" != "$target_sha" ]]; then
    echo "::error::Tag $tag points to $tag_commit, not the built commit $target_sha. Choose an unused version." >&2
    exit 1
  fi
  if [[ -z "$tag_commit" ]]; then
    if [[ "$mode" == require || "$mode" == verify ]]; then
      echo "::error::Reserved tag $tag is missing; refusing to release a different commit" >&2
      exit 1
    elif [[ "$mode" == reserve ]]; then
      # Reserve before the expensive build while this commit's workflows are
      # still current. contents:write can create a release from this existing
      # tag later, even if main changes workflows. No tag is moved or deleted.
      if created_sha="$(gh api --method POST "repos/$repository/git/refs" \
          -f ref="refs/tags/$tag" -f sha="$target_sha" --jq '.object.sha')"; then
        if [[ "$created_sha" != "$target_sha" ]]; then
          echo "::error::Created tag did not match the requested build commit" >&2
          exit 1
        fi
      else
        # A concurrent setup may have reserved it. Accept only a successful
        # read proving the same commit and no existing release; never force it.
        bash "$0" "$event_name" "$repository" "$tag" "$target_sha" require
        exit $?
      fi
    fi
  fi
fi
echo 'build_required=true'
