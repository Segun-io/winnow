# Coding standards

What a linter can't check. Whoever writes a change follows this, and whoever reviews it holds the change to it. Both rules come from the v1 build ([#1](https://github.com/Segun-io/winnow/issues/1)), and the PRs are named so the reason can be looked up.

## Files that are not Winnow's

A source can be the only copy of someone's photos, and the [spec](docs/specs/winnow.md)'s first "Never" is to modify, move or delete anything in one. In the v1 build, review found 16 ways to do that, or to touch some other file that isn't Winnow's, in seven PRs (#23, #24, #25, #42, #47, #54, #55). Eleven of them blocked the PR, and half went through a link.

- **Before code writes, replaces, moves or deletes a file, it shows that the path is Winnow's:** in the project folder, its thumbnail cache or the output folder the user picked, and not in a source. A path counts by where it really is. Any part of it can be a symbolic link, a hard link or a second way into the same folder, and can become one between two looks at it.
- **The same goes for reading back what Winnow wrote,** such as a cached thumbnail or the files SQLite keeps beside the database. A link there serves or overwrites someone else's bytes.
- **Use `src/main/safe-files.ts`** (`leadsInto`, `checkNoLinks`, `openWithoutLinks`, `openInside`). Don't compare path strings.
- **The export only creates files.** ESLint keeps everything else out of `src/main/export.ts`. Don't work around it.
- **Each such path has a test** that puts a link, or a file of another program, where Winnow expects its own, and then compares the whole folder before and after.

## What blocks a PR in review

A finding blocks when it could realistically do one of these, in ordinary use by one person:

- lose or change a photo or video, or export the wrong one;
- give an item a wrong date, album or flag, so that the wrong item is hidden, discarded or left out;
- lose a decision, or apply it to another item;
- hang the app;
- leave a "Done means" line of the issue unmet.

Ordinary use includes accidents: a drive that is unplugged, a folder that is moved or renamed, a scan or an export that is interrupted or run twice, and links that are already there when Winnow looks.

Everything else is reported as not blocking. For the project's own files, three cases were accepted as that in #11: a file made to deceive Winnow, a link put there while the project is open, and one project's journal beside another project's database. The export is held to more, as the spec says: it has to be safe even when a folder is swapped for a link while it runs.
