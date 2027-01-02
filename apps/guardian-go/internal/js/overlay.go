package js

import "reflect"

// Overlay is what `{...raw, ...known}` written back gives when known is a typed view of raw
// (a Go struct read from it): raw's properties the struct does not know are kept, in their
// place; every property the struct knows takes its value from known (an omitempty field left
// empty removes it, as a JavaScript `undefined` disappears from JSON.stringify). raw may be
// nil (nothing to keep). The other Guardian (and an older one put back) reads what this one
// does not, so a state file never loses them.
func Overlay(raw *Object, known any) (*Object, error) {
	v, err := ToValue(known)
	if err != nil {
		return nil, err
	}
	typed, ok := v.(*Object)
	if !ok {
		return nil, nil
	}
	out := NewObject()
	if raw != nil {
		out = raw.Clone()
	}
	rt := reflect.TypeOf(known)
	for rt.Kind() == reflect.Pointer {
		rt = rt.Elem()
	}
	if rt.Kind() == reflect.Struct {
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			if !f.IsExported() {
				continue
			}
			if name, _, skip := fieldTag(f); !skip && !typed.Has(name) {
				out.Delete(name)
			}
		}
	}
	for _, k := range typed.Keys() {
		out.Set(k, typed.Value(k))
	}
	return out, nil
}
