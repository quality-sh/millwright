drain_relay() {
  kill -QUIT "$1" && wait "$1" && touch "$MW_RELAY_DIR/drained"
}
