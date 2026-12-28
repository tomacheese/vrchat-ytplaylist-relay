# yt-dlp ships with this cache off, so every run re-parses the whole player JavaScript before solving
# a challenge, which takes over 20 s on a small host. The attribute is private: after a yt-dlp update
# that renames it, this assignment silently does nothing.
from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP

EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = True
