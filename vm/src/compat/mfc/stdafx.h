// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/mfc/stdafx.h -- a stand-in for MUSHclient's precompiled header, so
 * that Dmetaph.cpp compiles unchanged into the module. A source gets it by
 * having this directory on its include path. It holds the part of MFC's
 * CString that Dmetaph.cpp and metaphone.cpp use. Anything else a source uses
 * is a compile error, which shows what would have to be added.
 *
 * The length is kept apart from the content, as in MFC. A zero byte written
 * with SetAt leaves the length alone, and copies and appends carry the bytes
 * after it, while whatever reads the string as a C string ends at it.
 */
#ifndef WEBMUSH_COMPAT_MFC_STDAFX_H
#define WEBMUSH_COMPAT_MFC_STDAFX_H

#include <stdarg.h>
#include <string.h>

#include <algorithm>
#include <string>

#define TRUE 1
#define FALSE 0

class CString {
 public:
  CString() {}
  CString(const char *s) : text(s) {}

  int GetLength() const { return static_cast<int>(text.size()); }
  bool IsEmpty() const { return text.empty(); }
  const char *GetString() const { return text.c_str(); }

  /* MFC throws for a position outside the string. Here GetAt gives 0 and
     SetAt does nothing. */
  char GetAt(int at) const { return at >= 0 && at < GetLength() ? text[at] : '\0'; }
  void SetAt(int at, char c) {
    if (at >= 0 && at < GetLength()) text[at] = c;
  }

  CString Mid(int first, int count) const {
    CString part;
    first = std::max(first, 0);
    if (first < GetLength()) part.text = text.substr(first, std::max(count, 0));
    return part;
  }

  /* The position of the first match, or -1. */
  int Find(char c) const { return Position(strchr(GetString(), c)); }
  int Find(const char *s) const { return Position(strstr(GetString(), s)); }

  int Insert(int at, const char *s) {
    text.insert(std::min(std::max(at, 0), GetLength()), s);
    return GetLength();
  }

  /* Upper case in the Windows 1252 code page, for ASCII and the letters from
     0xE0 up that have a capital 0x20 below. */
  CString &MakeUpper() {
    for (char &c : text) {
      const unsigned char u = static_cast<unsigned char>(c);
      if ((u >= 'a' && u <= 'z') || (u >= 0xE0 && u <= 0xFE && u != 0xF7))
        c = static_cast<char>(u - 0x20);
    }
    return *this;
  }

  CString &operator+=(const char *s) {
    text += s;
    return *this;
  }
  CString &operator+=(const CString &s) {
    text += s.text;
    return *this;
  }

  friend CString operator+(const char *a, const CString &b) { return CString(a) += b; }
  friend bool operator==(const CString &a, const char *b) { return strcmp(a.GetString(), b) == 0; }

 private:
  int Position(const char *found) const {
    return found == NULL ? -1 : static_cast<int>(found - GetString());
  }

  std::string text;
};

#endif
