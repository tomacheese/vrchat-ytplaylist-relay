# Off by default in yt-dlp, so every JavaScript challenge re-parses the whole player.
# The attribute is private: if a yt-dlp update renames it, this assignment silently does nothing.
from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP

EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = True
