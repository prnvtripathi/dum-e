// Exchanges two paths in one step, so a complete app is always in place.
ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
const RENAME_SWAP = 2;
// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run(argv) {
  // osascript exits 0 unless the script throws.
  if ($.renamex_np(argv[0], argv[1], RENAME_SWAP) !== 0) throw new Error("renamex_np failed");
}
